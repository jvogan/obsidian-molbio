/**
 * primer.ts — Primer design with nearest-neighbor thermodynamics.
 *
 * Pure functions; zero Obsidian imports. Safe for test bundling.
 *
 * Implements:
 *   - tmNearestNeighbor — SantaLucia 1998 NN parameters + Owczarzy 2008 mixed salts
 *   - gcClamp           — G/C count in last 5 bases
 *   - scorePrimer       — composite quality score (0–100)
 *   - specificityScore  — off-target penalty via approximate matching
 *   - designPrimerPairs — pair generation with product-size + Tm constraints
 *   - designPrimersForFeature — convenience wrapper around a Plasmid feature
 *
 * References:
 *   SantaLucia J. (1998) A unified view of polymer, dumbbell, and
 *   oligonucleotide DNA nearest-neighbor thermodynamics.
 *   PNAS 95(4):1460-1465.
 *
 *   Owczarzy R. et al. (2004) Effects of sodium ions on DNA duplex
 *   oligomers: Improved predictions of melting temperatures.
 *   Biochemistry 43:3537-3554.
 *   Owczarzy R. et al. (2008) Predicting stability of DNA duplexes in
 *   solutions containing magnesium and monovalent cations. Biochemistry 47:5336-5353.
 */

import { reverseComplement } from "./bio";
import type { Plasmid } from "./types";

// ────────────────────────────────────────────────────────────────────────────
// SantaLucia 1998 NN parameters
// ────────────────────────────────────────────────────────────────────────────

/**
 * Nearest-neighbor enthalpy (kcal/mol) and entropy (cal/K/mol) for each
 * dinucleotide pair, keyed as the 5'-3' sequence on the top strand.
 * All values from SantaLucia 1998, Table 2 (unified parameters).
 */
interface NNParam {
  dH: number; // kcal/mol
  dS: number; // cal/K/mol
}

const NN_PARAMS: Record<string, NNParam> = {
  AA: { dH: -7.9, dS: -22.2 },
  AT: { dH: -7.2, dS: -20.4 },
  TA: { dH: -7.2, dS: -21.3 },
  CA: { dH: -8.5, dS: -22.7 },
  GT: { dH: -8.4, dS: -22.4 },
  CT: { dH: -7.8, dS: -21.0 },
  GA: { dH: -8.2, dS: -22.2 },
  CG: { dH: -10.6, dS: -27.2 },
  GC: { dH: -9.8, dS: -24.4 },
  GG: { dH: -8.0, dS: -19.9 },
  // Mirror pairs (complement symmetry: XY == rc(XY) for SantaLucia)
  TT: { dH: -7.9, dS: -22.2 }, // == AA/TT
  TG: { dH: -8.5, dS: -22.7 }, // == CA/GT (5'TG3' / 3'AC5')
  AC: { dH: -8.4, dS: -22.4 }, // == GT/CA
  AG: { dH: -7.8, dS: -21.0 }, // == CT/GA
  TC: { dH: -8.2, dS: -22.2 }, // == GA/CT
  CC: { dH: -8.0, dS: -19.9 }, // == GG/CC
};

// Gas constant in cal/(K·mol)
const R_CAL = 1.9872;

// ────────────────────────────────────────────────────────────────────────────
// Public interfaces
// ────────────────────────────────────────────────────────────────────────────

export interface TmOptions {
  /** Monovalent salt (Na+/K+ equivalent) in mol/L. Default 0.05 (50 mM). */
  naConc?: number;
  /** Mg2+ concentration in mol/L before dNTP chelation. Default 0.0015 (1.5 mM). */
  mgConc?: number;
  /** Total dNTP concentration in mol/L. Default 0.0006 (0.6 mM). */
  dntpConc?: number;
  /** Total strand concentration in mol/L. Default 50e-9 (50 nM). */
  primerConc?: number;
  /** Default matches primer3-py 2.3.1 (its integer division drops the Mg length
   * term). "published" includes equation 16's length term, as newer Primer3 does.
   * Both modes use the same Owczarzy regime selection and dNTP chelation. */
  owczarzyVersion?: "primer3-2.3.1" | "published";
}

export interface PrimerScoreOptions {
  /** Target melting temperature in °C. Default 60. */
  targetTm?: number;
  /** Acceptable deviation from targetTm (half-width). Default 3. */
  targetTmTolerance?: number;
  /** Minimum acceptable GC count in the last 5 bases. Default 0; prefer 1–3. */
  minGcClamp?: number;
  /** Maximum acceptable GC count in the last 5 bases. Default 5; prefer 1–3. */
  maxGcClamp?: number;
  /** Minimum GC fraction (0–1). Default 0.20; scoring prefers 0.50. */
  minGc?: number;
  /** Maximum GC fraction (0–1). Default 0.80; scoring prefers 0.50. */
  maxGc?: number;
  /** Minimum primer length in bp. Default 18. */
  minLength?: number;
  /** Maximum primer length in bp. Default 27. */
  maxLength?: number;
}

export interface PrimerQuality {
  tm: number;
  gc: number;           // fraction 0–1
  gcClamp: number;      // 0–5
  length: number;
  score: number;        // 0–100, higher = better
  warnings: string[];
  /** Preferences missed inside the hard limits; shown without a failure state. */
  advisories?: string[];
  /** Whether Tm, GC, clamp, length, homopolymer runs and structures meet the limits; absent for external scores. */
  withinLimits?: boolean;
  selfDimerDG: number;  // kcal/mol, most negative = worst self-dimer
  hairpinDG: number;    // kcal/mol, most negative = worst hairpin
  /** Structure melting temperatures at the default PCR concentrations (°C). */
  selfDimerTm?: number;
  hairpinTm?: number;
}

export interface PrimerDesignConstraints {
  minGc?: number;
  maxGc?: number;
  minGcClamp?: number;
  maxTmDifference?: number;
}

export function meetsPrimerConstraints(quality: PrimerQuality, constraints?: PrimerDesignConstraints): boolean {
  return quality.gc >= (constraints?.minGc ?? 0) && quality.gc <= (constraints?.maxGc ?? 1)
    && quality.gcClamp >= (constraints?.minGcClamp ?? 0);
}

export interface PrimerPairOptions extends PrimerDesignConstraints {
  /** Ordered 5′ tails; only structure checks include these non-annealing bases. */
  forwardTail?: string;
  reverseTail?: string;
  topology?: "linear" | "circular";
  minProductSize?: number;  // default 100
  maxProductSize?: number;  // default 3000
  targetTm?: number;        // default 60
  tmTolerance?: number;     // default 3
  /** [min, max] primer length. Default [18, 27]. */
  lengthRange?: [number, number];
  /** Initial flank to search. If no target-Tm pair exists, search widens up to 3× (capped at 160 bp). Default 40. */
  flankingWindow?: number;
  /** Maximum number of primer pairs to return. Default 10. */
  maxCandidates?: number;
}

// Primer3's published Tm/GC/length bounds admit the real pUC19 61% GC primer
// without making it optimal. Scores still prefer target Tm and 50% GC; keep
// clamp/fold preferences and reject runs >5. See docs/primer-design-defaults.md.
export const PRIMER_DESIGN_DEFAULTS = {
  targetTm: 60, tmTolerance: 3, minGc: 0.20, maxGc: 0.80,
  minLength: 18, maxLength: 27,
};

export const PRIMER_DG_WARNING = { selfDimer: -9, hairpin: -3 } as const;
export const POLYMERASE_PRESETS = { standard: "Standard", q5: "NEB Q5", phusion: "Phusion", taq: "Taq" } as const;
export type PolymerasePreset = keyof typeof POLYMERASE_PRESETS;
export function polymerasePreset(value: unknown): PolymerasePreset {
  return typeof value === "string" && Object.hasOwn(POLYMERASE_PRESETS, value) ? value as PolymerasePreset : "standard";
}

/** Starting estimates for plasmid templates, from the Q5, Phusion and Taq product guides.
 * Uses the annealing arms only. Report an unknown Ta for unresolved melting temperatures. */
export function pcrCyclingEstimate(preset: PolymerasePreset, fwdTm: number, revTm: number, fwdLength: number, revLength: number, bp: number): string {
  const lower = Math.min(fwdTm, revTm);
  const short = (fwdTm <= revTm ? fwdLength : revLength) <= 20;
  const offset = preset === "q5" ? 3 : preset === "phusion" ? (short ? 0 : 3) : -5;
  const secondsPerKb = preset === "q5" ? 20 : preset === "phusion" ? 15 : 60;
  const seconds = Math.max(preset === "taq" || preset === "standard" ? 45 : 1, Math.ceil(bp / 1000 * secondsPerKb));
  return `Estimated Ta ${Number.isFinite(lower) ? Math.min(72, lower + offset).toFixed(1) + " °C" : "unknown"} · extension ${seconds} s`;
}

/** Primer3 MAX_HAIRPIN_TH / MAX_SELF_ANY_TH / PAIR_MAX_COMPL_ANY_TH defaults.
 * https://primer3.org/manual.html; compare unrounded Tms to this ceiling. */
export const PRIMER_STRUCTURE_TM_LIMIT = 47;
export const NO_CLEAN_PRIMER_PAIR_WARNING = "No pair met both the design limits and the 47 °C structure screen in the searched region.";

export interface PrimerCandidate {
  seq: string;
  start: number;  // 1-based, position on the original template
  end: number;    // 1-based
  strand: 1 | -1;
  quality: PrimerQuality;
  /**
   * Specificity within the supplied template. This is not a genome-wide
   * off-target search; it identifies additional primer-like binding sites on
   * either template strand.
   */
  specificity: PrimerSpecificity;
  /** External tool did not supply MolBio-only quality metrics. */
  externalScoresMissing?: boolean;
}

/** Opens the pair-level template specificity warning in `PrimerPair.warnings`. */
export const PRIMER_TM_METHOD = "primer3 2.3.1 oligotm: SantaLucia 1998 nearest-neighbor, Owczarzy 2008 mixed-salt correction; 50 mM monovalent salt, 1.5 mM Mg, 0.6 mM dNTPs, 50 nM primer.";

export const PAIR_SPECIFICITY_WARNING_PREFIX = "Template-local specificity ";

/**
 * A pair's warnings for its result row. The row header already shows the
 * pair's template specificity, so the pair-level specificity warning is left
 * out; each primer's own off-target warning stays.
 */
export function primerPairRowWarnings(pair: PrimerPair): string[] {
  return [
    ...pair.warnings.filter((warning) => !warning.startsWith(PAIR_SPECIFICITY_WARNING_PREFIX)),
    ...pair.forward.quality.warnings.map((warning) => `Forward: ${warning}`),
    ...pair.reverse.quality.warnings.map((warning) => `Reverse: ${warning}`),
  ];
}

export interface PrimerPair {
  forward: PrimerCandidate;
  reverse: PrimerCandidate;
  productSize: number;
  tmDifference: number;
  overallScore: number; // 0–100
  crossDimerDG: number; // kcal/mol, most negative = worst cross-dimer between fwd/rev
  crossDimerTm?: number;
  /** False when any hairpin, self-dimer or pair dimer exceeds 47 °C. */
  structureWithinLimits?: boolean;
  /** Conservative pair specificity: the lower of the two primer scores. */
  specificityScore: number;
  /** Pair-level warnings, including template-local off-target risk. */
  warnings: string[];
  /** External tools may omit MolBio-only specificity and dimer metrics. */
  externalScoresMissing?: boolean;
  /** Primer3's pair penalty, when the pair came from Boulder-IO output. */
  penalty?: number;
}

// ────────────────────────────────────────────────────────────────────────────
// Edge-of-template feasibility helpers
// ────────────────────────────────────────────────────────────────────────────
//
// The pair-mode primer designer requires:
//   • the forward primer's 3' end ≤ (targetStart - 1) — i.e. ≥ minLength
//     bases of UPSTREAM sequence are available before the target
//   • the reverse primer's 5' end ≥ (targetEnd + 1) — i.e. ≥ minLength
//     bases of DOWNSTREAM sequence are available after the target
//
// When the target hugs either edge (e.g. target=1 on a linear template, or
// target=N on an N-bp template), the candidate loop produces zero
// forward/reverse primers and the algorithm silently returns `[]`. A generic
// "No primers matching criteria — try increasing Tm tolerance, …" message
// would be USELESS for this geometric problem: no Tm tolerance change will
// conjure upstream sequence that isn't there.
//
// These helpers let the modal:
//   1. Detect the no-flanking case BEFORE running the algorithm so it can
//      auto-clamp the target to the smallest legal window, AND
//   2. Surface a specific actionable error message when the algorithm
//      still returns 0 pairs because the OPPOSITE edge is also too tight.

/**
 * Feasibility report for placing a primer pair around `[targetStart..targetEnd]`
 * on a linear template of length `sequenceLength`.
 *
 * `clampedStart` / `clampedEnd` are the smallest adjustment that gives each
 * primer side at least `minPrimerLength` bp of flanking room. They equal the
 * original targets when no adjustment is needed.
 *
 * `feasible` is true iff there is enough total template length to fit both
 * primers plus a target of length ≥ 1 (i.e. `sequenceLength ≥ 2·minPrimerLength + 1`).
 * When `feasible` is false, no clamp can rescue the design and the modal must
 * surface the specific error message in `errorMessage`.
 */
export interface PrimerPairFeasibility {
  feasible: boolean;
  clampedStart: number;
  clampedEnd: number;
  /** True if `clampedStart > targetStart` (target was moved to give forward primer room). */
  startWasClamped: boolean;
  /** True if `clampedEnd < targetEnd` (target was moved to give reverse primer room). */
  endWasClamped: boolean;
  /** Minimum upstream bases required = `minPrimerLength`. */
  minUpstream: number;
  /** Minimum downstream bases required = `minPrimerLength`. */
  minDownstream: number;
  /** Human-readable description of the clamp (Notice copy) when something was clamped, else `null`. */
  notice: string | null;
  /** Human-readable error when `feasible` is false, else `null`. */
  errorMessage: string | null;
}

/**
 * Compute primer-pair feasibility for `[targetStart..targetEnd]` on a template
 * of length `sequenceLength`, given the minimum primer length the algorithm
 * will consider. Returns auto-clamped target bounds + Notice/error copy.
 *
 * This is a pure function — it does not call `designPrimerPairs` and does
 * not allocate beyond the returned report. Safe to call repeatedly from
 * the modal's input-change handlers.
 *
 * Contract:
 *   • If `targetStart < minPrimerLength + 1`, the forward primer cannot fit;
 *     `clampedStart` is bumped to `minPrimerLength + 1` and `notice` describes
 *     the adjustment.
 *   • If `targetEnd > sequenceLength - minPrimerLength`, the reverse primer
 *     cannot fit; `clampedEnd` is dropped to `sequenceLength - minPrimerLength`
 *     and `notice` describes the adjustment.
 *   • If the clamp would invert the target (`clampedStart > clampedEnd`),
 *     `feasible` is `false` and `errorMessage` explains which side has no room.
 *   • If the template is too short to hold both primers + a 1 bp target
 *     (`sequenceLength < 2 * minPrimerLength + 1`), `feasible` is `false`.
 */
export function analyzePrimerPairFeasibility(
  targetStart: number,
  targetEnd: number,
  sequenceLength: number,
  minPrimerLength: number,
): PrimerPairFeasibility {
  if (
    !Number.isSafeInteger(targetStart)
    || !Number.isSafeInteger(targetEnd)
    || !Number.isSafeInteger(sequenceLength)
    || !Number.isSafeInteger(minPrimerLength)
  ) {
    throw new RangeError("Primer feasibility coordinates and lengths must be finite safe integers.");
  }
  if (sequenceLength < 1 || minPrimerLength < 1) {
    throw new RangeError("Primer feasibility sequence and primer lengths must be positive.");
  }
  if (targetStart < 1 || targetEnd < targetStart || targetEnd > sequenceLength) {
    throw new RangeError(`Primer feasibility target must be an inclusive range within 1..${sequenceLength}.`);
  }
  const minUpstream = minPrimerLength;
  const minDownstream = minPrimerLength;

  // Absolute floor: template must fit fwd primer + ≥1 bp target + rev primer.
  if (sequenceLength < 2 * minPrimerLength + 1) {
    return {
      feasible: false,
      clampedStart: targetStart,
      clampedEnd: targetEnd,
      startWasClamped: false,
      endWasClamped: false,
      minUpstream,
      minDownstream,
      notice: null,
      errorMessage:
        `Template too short for primer-pair design — needs at least ` +
        `${2 * minPrimerLength + 1} bp (2 × ${minPrimerLength} bp primers + 1 bp target), ` +
        `got ${sequenceLength} bp. Try shortening the minimum primer length, or use ` +
        `single-primer mode (no pair geometry constraint).`,
    };
  }

  const minLegalStart = minPrimerLength + 1; // 1-based; primer end is at targetStart - 1
  const maxLegalEnd = sequenceLength - minPrimerLength;

  let clampedStart = targetStart;
  let clampedEnd = targetEnd;
  let startWasClamped = false;
  let endWasClamped = false;

  if (targetStart < minLegalStart) {
    clampedStart = minLegalStart;
    startWasClamped = true;
  }
  if (targetEnd > maxLegalEnd) {
    clampedEnd = maxLegalEnd;
    endWasClamped = true;
  }

  // After clamp, did we invert the inclusive target? Equality is a valid
  // one-base target: e.g. 18 bp primer + 1 bp target + 18 bp primer fits a
  // 37 bp template exactly.
  if (clampedStart > clampedEnd) {
    return {
      feasible: false,
      clampedStart,
      clampedEnd,
      startWasClamped,
      endWasClamped,
      minUpstream,
      minDownstream,
      notice: null,
      errorMessage:
        `Target [${targetStart}..${targetEnd}] is too close to the sequence edges for ` +
        `pair-mode design — forward primer needs ${minPrimerLength} bp upstream and ` +
        `reverse primer needs ${minPrimerLength} bp downstream. Shrink the target, move it ` +
        `to the interior of the sequence, or use single-primer mode.`,
    };
  }

  // Successful clamp (or no-op).
  let notice: string | null = null;
  if (startWasClamped && endWasClamped) {
    notice =
      `Target auto-adjusted from ${targetStart}..${targetEnd} → ${clampedStart}..${clampedEnd} ` +
      `to give ${minPrimerLength} bp flanking room on both sides for primer placement.`;
  } else if (startWasClamped) {
    notice =
      `Target start auto-adjusted from ${targetStart} → ${clampedStart} ` +
      `to give the forward primer ${minPrimerLength} bp of upstream sequence to bind.`;
  } else if (endWasClamped) {
    notice =
      `Target end auto-adjusted from ${targetEnd} → ${clampedEnd} ` +
      `to give the reverse primer ${minPrimerLength} bp of downstream sequence to bind.`;
  }

  return {
    feasible: true,
    clampedStart,
    clampedEnd,
    startWasClamped,
    endWasClamped,
    minUpstream,
    minDownstream,
    notice,
    errorMessage: null,
  };
}

// ────────────────────────────────────────────────────────────────────────────
// Tm via nearest-neighbor thermodynamics (SantaLucia 1998)
// ────────────────────────────────────────────────────────────────────────────

const PRIMER_BASE_2BIT = new Int8Array(128);
PRIMER_BASE_2BIT.fill(-1);
PRIMER_BASE_2BIT[65] = 0; PRIMER_BASE_2BIT[97] = 0;  // A/a
PRIMER_BASE_2BIT[67] = 1; PRIMER_BASE_2BIT[99] = 1;  // C/c
PRIMER_BASE_2BIT[71] = 2; PRIMER_BASE_2BIT[103] = 2; // G/g
PRIMER_BASE_2BIT[84] = 3; PRIMER_BASE_2BIT[116] = 3; // T/t

const NN_DH_LUT = new Float64Array(16);
const NN_DS_LUT = new Float64Array(16);
(() => {
  for (const [dinuc, param] of Object.entries(NN_PARAMS)) {
    const idx = (PRIMER_BASE_2BIT[dinuc.charCodeAt(0)] << 2) | PRIMER_BASE_2BIT[dinuc.charCodeAt(1)];
    NN_DH_LUT[idx] = param.dH;
    NN_DS_LUT[idx] = param.dS;
  }
})();

const PRIMER_IUPAC_MASK = new Uint8Array(128);
(() => {
  const entries: ReadonlyArray<readonly [string, number]> = [
    ["A", 0b0001], ["C", 0b0010], ["G", 0b0100], ["T", 0b1000],
    ["M", 0b0011], ["R", 0b0101], ["S", 0b0110], ["V", 0b0111],
    ["W", 0b1001], ["Y", 0b1010], ["H", 0b1011], ["K", 0b1100],
    ["D", 0b1101], ["B", 0b1110], ["N", 0b1111],
  ];
  for (const [ch, mask] of entries) {
    const code = ch.charCodeAt(0);
    PRIMER_IUPAC_MASK[code] = mask;
    PRIMER_IUPAC_MASK[code + 32] = mask;
  }
})();

/**
 * Compute melting temperature using nearest-neighbor thermodynamics
 * (SantaLucia 1998) with optional salt correction (Owczarzy 2004/2008).
 *
 * @param seq    DNA sequence, 5'→3', uppercase or lowercase.
 * @param options  Monovalent, Mg2+, dNTP and oligo concentrations, all in mol/L.
 * @returns Tm in °C.
 * @throws Error for non-ACGT characters or sequences < 2 bases.
 */
export function tmNearestNeighbor(seq: string, options?: TmOptions): number {
  const len = seq.length;
  if (len < 2) {
    throw new Error("tmNearestNeighbor: sequence must be at least 2 bases");
  }

  const naConc = options?.naConc ?? 0.05;
  const mgConc = options?.mgConc ?? 0.0015;
  const dntpConc = options?.dntpConc ?? 0.0006;
  const primerConc = options?.primerConc ?? 50e-9;

  // Validate sequence bases while accumulating nearest-neighbor ΔH/ΔS and GC count.
  const c0 = seq.charCodeAt(0);
  const bFirst = c0 < 128 ? PRIMER_BASE_2BIT[c0] : -1;
  if (bFirst < 0) {
    throw new Error(
      `tmNearestNeighbor: invalid characters in sequence "${seq}". Only A, C, G, T are accepted.`,
    );
  }

  let totalDH = 0; // kcal/mol
  let totalDS = 0; // cal/K/mol
  let gcCount = (bFirst === 1 || bFirst === 2) ? 1 : 0;
  let prev = bFirst;
  for (let i = 1; i < len; i++) {
    const ci = seq.charCodeAt(i);
    const bi = ci < 128 ? PRIMER_BASE_2BIT[ci] : -1;
    if (bi < 0) {
      throw new Error(
        `tmNearestNeighbor: invalid characters in sequence "${seq}". Only A, C, G, T are accepted.`,
      );
    }
    const idx = (prev << 2) | bi;
    totalDH += NN_DH_LUT[idx];
    totalDS += NN_DS_LUT[idx];
    if (bi === 1 || bi === 2) gcCount++;
    prev = bi;
  }

  if (!Number.isFinite(naConc) || naConc < 0) {
    throw new Error("tmNearestNeighbor: naConc must be a nonnegative finite concentration");
  }
  if (!Number.isFinite(mgConc) || mgConc < 0) {
    throw new Error("tmNearestNeighbor: mgConc must be a nonnegative finite concentration");
  }
  if (!Number.isFinite(dntpConc) || dntpConc < 0) {
    throw new Error("tmNearestNeighbor: dntpConc must be a nonnegative finite concentration");
  }
  if (naConc === 0 && mgConc <= dntpConc) {
    throw new Error("tmNearestNeighbor: monovalent or free Mg2+ concentration must be positive");
  }
  if (!Number.isFinite(primerConc) || primerConc <= 0) {
    throw new Error("tmNearestNeighbor: primerConc must be a positive finite concentration");
  }

  // Initiation corrections based on terminal bases.
  if (bFirst === 1 || bFirst === 2) {
    totalDH += 0.1;   // ΔH for GC initiation, kcal/mol
    totalDS += -2.8;  // ΔS for GC initiation, cal/K/mol
  } else {
    totalDH += 2.3;   // ΔH for AT initiation, kcal/mol
    totalDS += 4.1;   // ΔS for AT initiation, cal/K/mol
  }
  if (prev === 1 || prev === 2) {
    totalDH += 0.1;
    totalDS += -2.8;
  } else {
    totalDH += 2.3;
    totalDS += 4.1;
  }

  // Symmetry correction: only for self-complementary (even-length palindromic) sequences.
  let selfComp = (len & 1) === 0;
  if (selfComp) {
    const half = len >>> 1;
    for (let i = 0; i < half; i++) {
      if (PRIMER_BASE_2BIT[seq.charCodeAt(i)] + PRIMER_BASE_2BIT[seq.charCodeAt(len - 1 - i)] !== 3) {
        selfComp = false;
        break;
      }
    }
  }
  if (selfComp) {
    totalDS += -1.4; // cal/K/mol
  }

  // Tm at 1 M NaCl (no salt correction yet).
  //
  // SantaLucia 1998 equations A/B use Ct for self-complementary duplexes and
  // Ct/4 for non-self-complementary duplexes. `primerConc` is documented as
  // total strand concentration, so omitting the divisor overestimates ordinary
  // PCR-primer Tm. Primer3 uses the same symmetry-dependent concentration
  // factor for both its SantaLucia and Owczarzy correction paths.
  //
  // ΔH in kcal/mol × 1000 → cal/mol; ΔS in cal/K/mol; R in cal/K/mol
  const concentrationFactor = selfComp ? 1 : 4;
  const lnCt = Math.log(primerConc / concentrationFactor);
  const tmKelvin = (totalDH * 1000) / (totalDS + R_CAL * lnCt);
  // Match Primer3 oligotm.c's Owczarzy branch, including its stoichiometric
  // dNTP chelation and 1e-11 M floor (not the alternative binding-equilibrium
  // approximation). mgConc: 0 explicitly selects the monovalent-only model.
  // https://github.com/primer3-org/primer3/blob/main/src/oligotm.c
  const freeMg = Math.max(1e-11, mgConc - dntpConc);
  const ratio = naConc === 0 ? 6 : Math.sqrt(freeMg) / naConc;
  const gcFrac = ((gcCount / len) * 100) / 100;
  const lnNa = Math.log(naConc);
  let correction: number;
  if (ratio < 0.22) {
    // Monovalent dominated: Owczarzy 2004 equation 22.
    correction = (4.29 * gcFrac - 3.95) * 1e-5 * lnNa + 9.40e-6 * lnNa ** 2;
  } else {
    // Mg dominated / mixed salts: Owczarzy 2008 equation 16 and figure 9.
    let a = 3.92e-5;
    let d = 1.42e-5;
    let g = 8.31e-5;
    if (ratio < 6) {
      a *= 0.843 - 0.352 * Math.sqrt(naConc) * lnNa;
      d *= 1.279 - 4.03e-3 * lnNa - 8.03e-3 * lnNa ** 2;
      g *= 0.486 - 0.258 * lnNa + 5.25e-3 * lnNa ** 3;
    }
    const lnMg = Math.log(freeMg);
    correction = a - 9.11e-6 * lnMg + gcFrac * (6.26e-5 + d * lnMg);
    // The pinned primer3-py 2.3.1 oligotm.c evaluates 1/(2*(len-1)) as an
    // integer (zero). Preserve that reference explicitly, rather than silently
    // claiming its output equals the complete published equation.
    if (options?.owczarzyVersion === "published") {
      correction += (-4.82e-4 + 5.25e-4 * lnMg + g * lnMg ** 2) / (2 * (len - 1));
    }
  }
  return 1 / (1 / tmKelvin + correction) - 273.15;
}

// ────────────────────────────────────────────────────────────────────────────
// GC clamp
// ────────────────────────────────────────────────────────────────────────────

/**
 * Count G or C in the last 5 bases of the primer (the 3' anchoring region).
 * For primers shorter than 5 bases, counts all bases.
 * Returns 0–5 (or 0–length for very short primers).
 */
export function gcClamp(seq: string): number {
  const len = seq.length;
  const start = len > 5 ? len - 5 : 0;
  let count = 0;
  for (let i = start; i < len; i++) {
    const c = seq.charCodeAt(i);
    if (c === 71 || c === 67 || c === 103 || c === 99) count++;
  }
  return count;
}

// ────────────────────────────────────────────────────────────────────────────
// ΔG helpers for dimer / hairpin checks (SantaLucia 1998 NN params at 37°C)
// ────────────────────────────────────────────────────────────────────────────

// SantaLucia & Hicks 2004 thermodynamic parameter data, as distributed in
// Primer3 primer3_config (primer3-py 2.3.1). H: cal/mol; S: cal/(mol K).
// Keys are top-left, top-right, bottom-left, bottom-right (bottom runs 3′→5′).
// Scientific parameter data only; the folding recurrence below is implemented here.
const FOLD_STACK: Record<string, readonly [number, number]> = {
  AATT: [-7900, -22.2],
  ACTG: [-8400, -22.4],
  AGTC: [-7800, -21],
  ATTA: [-7200, -20.4],
  CAGT: [-8500, -22.7],
  CCGG: [-8000, -19.9],
  CGGC: [-10600, -27.2],
  CTGA: [-7800, -21],
  GACT: [-8200, -22.2],
  GCCG: [-9800, -24.4],
  GGCC: [-8000, -19.9],
  GTCA: [-8400, -22.4],
  TAAT: [-7200, -21.3],
  TCAG: [-8200, -22.2],
  TGAC: [-8500, -22.7],
  TTAA: [-7900, -22.2],
};
const FOLD_MISMATCH: Record<string, readonly [number, number]> = {
  AAAT: [4700, 12.9],
  AACT: [7600, 20.2],
  AAGT: [3000, 7.4],
  AATA: [1200, 1.7],
  AATC: [2300, 4.6],
  AATG: [-600, -2.3],
  ACAG: [-2900, -9.8],
  ACCG: [-700, -3.8],
  ACGG: [500, 3.2],
  ACTA: [5300, 14.6],
  ACTC: [-10, -4.4],
  ACTT: [700, 0.2],
  AGAC: [-900, -4.2],
  AGCC: [600, -0.6],
  AGGC: [-4000, -13.2],
  AGTA: [-700, -2.3],
  AGTG: [-3100, -9.5],
  AGTT: [1000, 0.9],
  ATAA: [1200, 1.7],
  ATCA: [5300, 14.6],
  ATGA: [-700, -2.3],
  ATTC: [-1200, -6.2],
  ATTG: [-2500, -8.3],
  ATTT: [-2700, -10.8],
  CAAT: [3400, 8],
  CACT: [6100, 16.4],
  CAGA: [-900, -4.2],
  CAGC: [1900, 3.7],
  CAGG: [-700, -2.3],
  CATT: [1000, 0.7],
  CCAG: [5200, 14.2],
  CCCG: [3600, 8.9],
  CCGA: [600, -0.6],
  CCGC: [-1500, -7.2],
  CCGT: [-800, -4.5],
  CCTG: [5200, 13.5],
  CGAC: [1900, 3.7],
  CGCC: [-1500, -7.2],
  CGGA: [-4000, -13.2],
  CGGG: [-4900, -15.3],
  CGGT: [-4100, -11.7],
  CGTC: [-1500, -6.1],
  CTAA: [2300, 4.6],
  CTCA: [-10, -4.4],
  CTGC: [-1500, -6.1],
  CTGG: [-2800, -8],
  CTGT: [-5000, -15.8],
  CTTA: [-1200, -6.2],
  GAAT: [700, 0.7],
  GACA: [-2900, -9.8],
  GACC: [5200, 14.2],
  GACG: [-600, -1],
  GAGT: [1600, 3.6],
  GATT: [-1300, -5.3],
  GCAG: [-600, -1],
  GCCA: [-700, -3.8],
  GCCC: [3600, 8.9],
  GCCT: [2300, 5.4],
  GCGG: [-6000, -15.8],
  GCTG: [-4400, -12.3],
  GGAC: [-700, -2.3],
  GGCA: [500, 3.2],
  GGCG: [-6000, -15.8],
  GGCT: [3300, 10.4],
  GGGC: [-4900, -15.3],
  GGTC: [-2800, -8],
  GGTT: [5800, 16.3],
  GTAA: [-600, -2.3],
  GTCC: [5200, 13.5],
  GTCG: [-4400, -12.3],
  GTCT: [-2200, -8.4],
  GTGA: [-3100, -9.5],
  GTTA: [-2500, -8.3],
  GTTG: [4100, 9.5],
  TAAC: [3400, 8],
  TAAG: [700, 0.7],
  TACT: [1200, 0.7],
  TAGT: [-100, -1.7],
  TATT: [200, -1.5],
  TCAA: [7600, 20.2],
  TCAC: [6100, 16.4],
  TCAT: [1200, 0.7],
  TCCG: [2300, 5.4],
  TCGG: [3300, 10.4],
  TCTG: [-2200, -8.4],
  TGAA: [3000, 7.4],
  TGAG: [1600, 3.6],
  TGAT: [-100, -1.7],
  TGCC: [-800, -4.5],
  TGGC: [-4100, -11.7],
  TGGT: [-1400, -6.2],
  TGTC: [-5000, -15.8],
  TTAC: [1000, 0.7],
  TTAG: [-1300, -5.3],
  TTAT: [200, -1.5],
  TTCA: [700, 0.2],
  TTGA: [1000, 0.9],
  TTGG: [5800, 16.3],
  TTTA: [-2700, -10.8],
};
const FOLD_INTERNAL_END: Record<string, readonly [number, number]> = {
  AAAT: [-2500, -6.3],
  AACT: [-2700, -7],
  AAGT: [-2400, -5.8],
  AATA: [-3100, -7.8],
  AATC: [-1600, -4],
  AATG: [-1900, -4.4],
  ACAG: [-8000, -22.5],
  ACCG: [-3200, -7.1],
  ACGG: [-4600, -11.4],
  ACTA: [-1800, -3.8],
  ACTC: [-100, -0.5],
  ACTT: [-900, -1.7],
  AGAC: [-4300, -10.7],
  AGCC: [-2700, -6],
  AGGC: [-6000, -15.5],
  AGTA: [-2500, -5.9],
  AGTG: [-1100, -2.1],
  AGTT: [-3200, -8.7],
  ATAA: [-3100, -7.8],
  ATCA: [-1800, -3.8],
  ATGA: [-2500, -5.9],
  ATTC: [-2300, -6.3],
  ATTG: [-3500, -9.4],
  ATTT: [-2400, -6.5],
  CAAT: [-2300, -5.9],
  CACT: [-700, -1.3],
  CAGA: [-4300, -10.7],
  CAGC: [-2600, -5.9],
  CAGG: [-3900, -9.6],
  CATT: [-700, -1.2],
  CCAG: [-5000, -13.8],
  CCCG: [-3900, -10.6],
  CCGA: [-2700, -6],
  CCGC: [-2100, -5.1],
  CCGT: [-3200, -8],
  CCTG: [-3000, -7.8],
  CGAC: [-2600, -5.9],
  CGCC: [-2100, -5.1],
  CGGA: [-6000, -15.5],
  CGGG: [-3800, -9.5],
  CGGT: [-3800, -9],
  CGTC: [-3900, -10.6],
  CTAA: [-1600, -4],
  CTCA: [-100, -0.5],
  CTGC: [-3900, -10.6],
  CTGG: [-6600, -18.7],
  CTGT: [-6100, -16.9],
  CTTA: [-2300, -6.3],
  GAAT: [-2000, -4.7],
  GACA: [-8000, -22.5],
  GACC: [-5000, -13.8],
  GACG: [-4300, -11.1],
  GAGT: [-1100, -2.7],
  GATT: [-3600, -9.8],
  GCAG: [-4300, -11.1],
  GCCA: [-3200, -7.1],
  GCCC: [-3900, -10.6],
  GCCT: [-4900, -13.5],
  GCGG: [-700, -19.2],
  GCTG: [-5900, -16.1],
  GGAC: [-3900, -9.6],
  GGCA: [-4600, -11.4],
  GGCG: [-700, -19.2],
  GGCT: [-5700, -15.9],
  GGGC: [-3800, -9.5],
  GGTC: [-6600, -18.7],
  GTAA: [-1900, -4.4],
  GTCC: [-3000, -7.8],
  GTCG: [-5900, -16.1],
  GTCT: [-7400, -21.2],
  GTGA: [-1100, -2.1],
  GTTA: [-3500, -9.4],
  TAAA: [-2500, -6.3],
  TAAC: [-2300, -5.9],
  TAAG: [-2000, -4.7],
  TACT: [-2500, -6.3],
  TAGT: [-3900, -10.5],
  TATT: [-3200, -8.9],
  TCAA: [-2700, -7],
  TCAC: [-700, -1.3],
  TCAT: [-2500, -6.3],
  TCCG: [-4900, -13.5],
  TCGG: [-5700, -15.9],
  TCTG: [-7400, -21.2],
  TGAA: [-2400, -5.8],
  TGAG: [-1100, -2.7],
  TGAT: [-3900, -10.5],
  TGCC: [-3200, -8],
  TGGC: [-3800, -9],
  TGTC: [-6100, -16.9],
  TTAC: [-700, -1.2],
  TTAG: [-3600, -9.8],
  TTAT: [-3200, -8.9],
  TTCA: [-900, -1.7],
  TTGA: [-3200, -8.7],
  TTTA: [-2400, -6.5],
};
const FOLD_TERMINAL: Record<string, readonly [number, number]> = {
  AAAT: [-2500, -6.3],
  AACT: [-2700, -7],
  AAGT: [-2400, -5.8],
  AATA: [-3100, -7.8],
  AATC: [-1600, -4],
  AATG: [-1900, -4.4],
  AATT: [-5000, -13.5],
  ACAG: [-8000, -22.5],
  ACCG: [-3200, -7.1],
  ACGG: [-4600, -11.4],
  ACTA: [-1800, -3.8],
  ACTC: [-100, -0.5],
  ACTG: [-6000, -16.1],
  ACTT: [-900, -1.7],
  AGAC: [-4300, -10.7],
  AGCC: [-2700, -6],
  AGGC: [-6000, -15.5],
  AGTA: [-2500, -5.9],
  AGTC: [-6000, -16.1],
  AGTG: [-1100, -2.1],
  AGTT: [-3200, -8.7],
  ATAA: [-3100, -7.8],
  ATCA: [-1800, -3.8],
  ATGA: [-2500, -5.9],
  ATTA: [-5000, -13.6],
  ATTC: [-2300, -6.3],
  ATTG: [-3500, -9.4],
  ATTT: [-2400, -6.5],
  CAAT: [-2300, -5.9],
  CACT: [-700, -1.3],
  CAGA: [-4300, -10.7],
  CAGC: [-2600, -5.9],
  CAGG: [-3900, -9.6],
  CAGT: [-6000, -16.1],
  CATT: [-700, -1.2],
  CCAG: [-5000, -13.8],
  CCCG: [-3900, -10.6],
  CCGA: [-2700, -6],
  CCGC: [-2100, -5.1],
  CCGG: [-7000, -19.3],
  CCGT: [-3200, -8],
  CCTG: [-3000, -7.8],
  CGAC: [-2600, -5.9],
  CGCC: [-2100, -5.1],
  CGGA: [-6000, -15.5],
  CGGC: [-7000, -19.3],
  CGGG: [-3800, -9.5],
  CGGT: [-3800, -9],
  CGTC: [-3900, -10.6],
  CTAA: [-1600, -4],
  CTCA: [-100, -0.5],
  CTGA: [-6000, -16.1],
  CTGC: [-3900, -10.6],
  CTGG: [-6600, -18.7],
  CTGT: [-6100, -16.9],
  CTTA: [-2300, -6.3],
  GAAT: [-2000, -4.7],
  GACA: [-8000, -22.5],
  GACC: [-5000, -13.8],
  GACG: [-4300, -11.1],
  GACT: [-6000, -16.1],
  GAGT: [-1100, -2.7],
  GATT: [-3600, -9.8],
  GCAG: [-4300, -11.1],
  GCCA: [-3200, -7.1],
  GCCC: [-3900, -10.6],
  GCCG: [-7000, -19.3],
  GCCT: [-4900, -13.5],
  GCGG: [-700, -19.2],
  GCTG: [-5900, -16.1],
  GGAC: [-3900, -9.6],
  GGCA: [-4600, -11.4],
  GGCC: [-7000, -19.3],
  GGCG: [-700, -19.2],
  GGCT: [-5700, -15.9],
  GGGC: [-3800, -9.5],
  GGTC: [-6600, -18.7],
  GTAA: [-1900, -4.4],
  GTCA: [-6000, -16.1],
  GTCC: [-3000, -7.8],
  GTCG: [-5900, -16.1],
  GTCT: [-7400, -21.2],
  GTGA: [-1100, -2.1],
  GTTA: [-3500, -9.4],
  TAAA: [-2500, -6.3],
  TAAC: [-2300, -5.9],
  TAAG: [-2000, -4.7],
  TAAT: [-5000, -14.2],
  TACT: [-2500, -6.3],
  TAGT: [-3900, -10.5],
  TATT: [-3200, -8.9],
  TCAA: [-2700, -7],
  TCAC: [-700, -1.3],
  TCAG: [-6000, -16.1],
  TCAT: [-2500, -6.3],
  TCCG: [-4900, -13.5],
  TCGG: [-5700, -15.9],
  TCTG: [-7400, -21.2],
  TGAA: [-2400, -5.8],
  TGAC: [-6000, -16.1],
  TGAG: [-1100, -2.7],
  TGAT: [-3900, -10.5],
  TGCC: [-3200, -8],
  TGGC: [-3800, -9],
  TGTC: [-6100, -16.9],
  TTAA: [-5000, -13.5],
  TTAC: [-700, -1.2],
  TTAG: [-3600, -9.8],
  TTAT: [-3200, -8.9],
  TTCA: [-900, -1.7],
  TTGA: [-3200, -8.7],
  TTTA: [-2400, -6.5],
};
const FOLD_DANGLE3: Record<string, readonly [number, number]> = {
  AAT: [-500, -1.1],
  ACT: [4700, 14.2],
  AGT: [-4100, -13.1],
  ATT: [-3800, -12.6],
  CAG: [-5900, -16.5],
  CCG: [-2600, -7.4],
  CGG: [-3200, -10.4],
  CTG: [-5200, -15],
  GAC: [-2100, -3.9],
  GCC: [-200, -0.1],
  GGC: [-3900, -11.2],
  GTC: [-4400, -13.1],
  TAA: [-700, -0.8],
  TCA: [4400, 14.9],
  TGA: [-1600, -3.6],
  TTA: [2900, 10.4],
};
const FOLD_DANGLE5: Record<string, readonly [number, number]> = {
  ATA: [-2900, -7.6],
  ATC: [-4100, -13],
  ATG: [-4200, -15],
  ATT: [-200, -0.5],
  CGA: [-3700, -10],
  CGC: [-4000, -11.9],
  CGG: [-3900, -10.9],
  CGT: [-4900, -13.8],
  GCA: [-6300, -17.1],
  GCC: [-4400, -12.6],
  GCG: [-5100, -14],
  GCT: [-4000, -10.9],
  TAA: [200, 2.3],
  TAC: [600, 3.3],
  TAG: [-1100, -1.6],
  TAT: [-6900, -20],
};
const FOLD_INTERIOR: readonly (readonly [number, number])[] = [
  [Infinity, 0],
  [Infinity, 0],
  [0, -10.31],
  [0, -11.6],
  [0, -12.89],
  [0, -14.18],
  [0, -14.83],
  [0, -15.47],
  [0, -15.79],
  [0, -15.79],
  [0, -16.26],
  [0, -16.76],
  [0, -17.15],
  [0, -17.41],
  [0, -17.74],
  [0, -18.05],
  [0, -18.34],
  [0, -18.7],
  [0, -18.96],
  [0, -19.02],
  [0, -19.25],
  [0, -19.48],
  [0, -19.7],
  [0, -19.9],
  [0, -20.31],
  [0, -20.5],
  [0, -20.68],
  [0, -20.86],
  [0, -21.03],
  [0, -21.28],
];
const FOLD_BULGE: readonly (readonly [number, number])[] = [
  [0, -12.89],
  [0, -9.35],
  [0, -9.99],
  [0, -10.31],
  [0, -10.64],
  [0, -11.28],
  [0, -11.92],
  [0, -12.57],
  [0, -13.21],
  [0, -13.86],
  [0, -14.32],
  [0, -14.5],
  [0, -14.89],
  [0, -15.47],
  [0, -15.81],
  [0, -16.12],
  [0, -16.41],
  [0, -16.76],
  [0, -17.02],
  [0, -17.08],
  [0, -17.32],
  [0, -17.55],
  [0, -17.76],
  [0, -17.97],
  [0, -18.05],
  [0, -18.24],
  [0, -18.42],
  [0, -18.6],
  [0, -18.77],
  [0, -19.02],
];
const FOLD_HAIRPIN: readonly (readonly [number, number])[] = [
  [Infinity, 0],
  [Infinity, 0],
  [0, -11.28],
  [0, -11.28],
  [0, -10.64],
  [0, -12.89],
  [0, -13.54],
  [0, -13.86],
  [0, -14.5],
  [0, -14.83],
  [0, -15.29],
  [0, -16.12],
  [0, -16.5],
  [0, -16.44],
  [0, -16.77],
  [0, -17.08],
  [0, -17.38],
  [0, -17.73],
  [0, -17.99],
  [0, -18.37],
  [0, -18.61],
  [0, -18.84],
  [0, -19.05],
  [0, -19.26],
  [0, -19.66],
  [0, -19.85],
  [0, -20.04],
  [0, -20.21],
  [0, -20.38],
  [0, -20.31],
];
const FOLD_TRILOOP: Record<string, readonly [number, number]> = {
  AGAAT: [-1500, 0],
  AGCAT: [-1500, 0],
  AGGAT: [-1500, 0],
  AGTAT: [-1500, 0],
  CGAAG: [-2000, 0],
  CGCAG: [-2000, 0],
  CGGAG: [-2000, 0],
  CGTAG: [-2000, 0],
  GGAAC: [-2000, 0],
  GGCAC: [-2000, 0],
  GGGAC: [-2000, 0],
  GGTAC: [-2000, 0],
  TGAAA: [-1500, 0],
  TGCAA: [-1500, 0],
  TGGAA: [-1500, 0],
  TGTAA: [-1500, 0],
};
const FOLD_TETRALOOP: Record<string, readonly [number, number]> = {
  AAAAAT: [500, -650],
  AAAACT: [700, 1610],
  AAACAT: [1000, 1610],
  ACTTGT: [0, 4190],
  AGAAAT: [-1100, 1610],
  AGAGAT: [-1100, 1610],
  AGATAT: [-1500, 1610],
  AGCAAT: [-1600, 1610],
  AGCGAT: [-1100, 1610],
  AGCTTT: [200, 1610],
  AGGAAT: [-1100, 1610],
  AGGGAT: [-1100, 1610],
  AGGGGT: [500, 640],
  AGTAAT: [-1600, 1610],
  AGTGAT: [-1100, 1610],
  AGTTCT: [800, 1610],
  ATTCGT: [-200, 1610],
  ATTTGT: [0, 1610],
  ATTTTT: [-500, 1610],
  CAAAAG: [500, -1290],
  CAAACG: [700, 0],
  CAACAG: [1000, 0],
  CAACCG: [0, 0],
  CCTTGG: [0, 2570],
  CGAAAG: [-1100, 0],
  CGAGAG: [-1100, 0],
  CGATAG: [-1500, 0],
  CGCAAG: [-1600, 0],
  CGCGAG: [-1100, 0],
  CGCTTG: [200, 0],
  CGGAAG: [-1100, 0],
  CGGGAG: [-1000, 0],
  CGGGGG: [500, -970],
  CGTAAG: [-1600, 0],
  CGTGAG: [-1100, 0],
  CGTTCG: [800, 0],
  CTTCGG: [-200, 0],
  CTTTGG: [0, 0],
  CTTTTG: [-500, 0],
  GAAAAC: [500, -3230],
  GAAACC: [700, 0],
  GAACAC: [1000, 0],
  GCTTGC: [0, 2570],
  GGAAAC: [-1100, 0],
  GGAGAC: [-1100, 0],
  GGATAC: [-1600, 0],
  GGCAAC: [-1600, 0],
  GGCGAC: [-1100, 0],
  GGCTTC: [200, 0],
  GGGAAC: [-1100, 0],
  GGGGAC: [-1100, 0],
  GGGGGC: [500, -970],
  GGTAAC: [-1600, 0],
  GGTGAC: [-1100, 0],
  GGTTCC: [800, 0],
  GTTCGC: [-200, 0],
  GTTTGC: [0, 0],
  GTTTTC: [-500, 0],
  TAAAAA: [500, 320],
  TAAACA: [700, 1610],
  TAACAA: [1000, 1610],
  TCTTGA: [0, 4190],
  TGAAAA: [-1100, 1610],
  TGAGAA: [-1100, 1610],
  TGATAA: [-1600, 1610],
  TGCAAA: [-1600, 1610],
  TGCGAA: [-1100, 1610],
  TGCTTA: [200, 1610],
  TGGAAA: [-1100, 1610],
  TGGGAA: [-1100, 1610],
  TGGGGA: [500, 640],
  TGTAAA: [-1600, 1610],
  TGTGAA: [-1100, 1610],
  TGTTCA: [800, 1610],
  TTTCGA: [-200, 1610],
  TTTTGA: [0, 1610],
  TTTTTA: [-500, 1610],
};

const FOLD_T = 310.15;
const FOLD_ASYM_FACTOR = 300 / FOLD_T;
const FOLD_MAX_LOOP = 30;

// Flat numeric lookup tables prebuilt from the readable scientific tables above,
// avoiding object allocations and string key concatenations in the DP inner loops.
interface FlatThermoTable {
  readonly has: Uint8Array;
  readonly h: Float64Array;
  readonly s: Float64Array;
}

function buildFlatThermoTable(
  table: Record<string, readonly [number, number]>,
  keyLen: number,
): FlatThermoTable {
  const size = 1 << (keyLen * 2);
  const has = new Uint8Array(size);
  const h = new Float64Array(size);
  const s = new Float64Array(size);
  for (const [key, value] of Object.entries(table)) {
    let idx = 0;
    for (let i = 0; i < keyLen; i++) {
      idx = (idx << 2) | PRIMER_BASE_2BIT[key.charCodeAt(i)];
    }
    has[idx] = 1;
    h[idx] = value[0];
    s[idx] = value[1];
  }
  return { has, h, s };
}

const FLAT_STACK = buildFlatThermoTable(FOLD_STACK, 4);
const FLAT_MISMATCH = buildFlatThermoTable(FOLD_MISMATCH, 4);
const FLAT_INTERNAL = buildFlatThermoTable(FOLD_INTERNAL_END, 4);
const FLAT_TERMINAL = buildFlatThermoTable(FOLD_TERMINAL, 4);
const FLAT_DANGLE3 = buildFlatThermoTable(FOLD_DANGLE3, 3);
const FLAT_DANGLE5 = buildFlatThermoTable(FOLD_DANGLE5, 3);
const FLAT_TRILOOP = buildFlatThermoTable(FOLD_TRILOOP, 5);
const FLAT_TETRALOOP = buildFlatThermoTable(FOLD_TETRALOOP, 6);

const FLAT_BULGE_H = Float64Array.from(FOLD_BULGE, (x) => x[0]);
const FLAT_BULGE_S = Float64Array.from(FOLD_BULGE, (x) => x[1]);
const FLAT_INTERIOR_H = Float64Array.from(FOLD_INTERIOR, (x) => x[0]);
const FLAT_INTERIOR_S = Float64Array.from(FOLD_INTERIOR, (x) => x[1]);
const FLAT_HAIRPIN_H = Float64Array.from(FOLD_HAIRPIN, (x) => x[0]);
const FLAT_HAIRPIN_S = Float64Array.from(FOLD_HAIRPIN, (x) => x[1]);

const STACK_HAS = FLAT_STACK.has;
const STACK_H = FLAT_STACK.h;
const STACK_S = FLAT_STACK.s;
const MISMATCH_HAS = FLAT_MISMATCH.has;
const MISMATCH_H = FLAT_MISMATCH.h;
const MISMATCH_S = FLAT_MISMATCH.s;
const INTERNAL_HAS = FLAT_INTERNAL.has;
const INTERNAL_H = FLAT_INTERNAL.h;
const INTERNAL_S = FLAT_INTERNAL.s;
const TERMINAL_HAS = FLAT_TERMINAL.has;
const TERMINAL_H = FLAT_TERMINAL.h;
const TERMINAL_S = FLAT_TERMINAL.s;
const DANGLE3_HAS = FLAT_DANGLE3.has;
const DANGLE3_H = FLAT_DANGLE3.h;
const DANGLE3_S = FLAT_DANGLE3.s;
const DANGLE5_HAS = FLAT_DANGLE5.has;
const DANGLE5_H = FLAT_DANGLE5.h;
const DANGLE5_S = FLAT_DANGLE5.s;
const TRILOOP_HAS = FLAT_TRILOOP.has;
const TRILOOP_H = FLAT_TRILOOP.h;
const TRILOOP_S = FLAT_TRILOOP.s;
const TETRALOOP_HAS = FLAT_TETRALOOP.has;
const TETRALOOP_H = FLAT_TETRALOOP.h;
const TETRALOOP_S = FLAT_TETRALOOP.s;

// Encode DNA string into 0=A, 1=C, 2=G, 3=T, 4=invalid/sentinel.
// Because 4 + x >= 4 !== 3, `a + b === 3` is true exclusively for Watson–Crick pairs.
function encodeFoldSeq(seq: string, out: Uint8Array, reversed: boolean): void {
  const n = seq.length;
  if (!reversed) {
    for (let i = 0; i < n; i++) {
      const c = seq.charCodeAt(i);
      const b = c < 128 ? PRIMER_BASE_2BIT[c] : -1;
      out[i] = b < 0 ? 4 : b;
    }
  } else {
    for (let i = 0; i < n; i++) {
      const c = seq.charCodeAt(n - 1 - i);
      const b = c < 128 ? PRIMER_BASE_2BIT[c] : -1;
      out[i] = b < 0 ? 4 : b;
    }
  }
}

function isEncodedSelfComplementary(codes: Uint8Array, n: number): boolean {
  if ((n & 1) !== 0) return false;
  const half = n >>> 1;
  for (let i = 0; i < half; i++) {
    if (codes[i] + codes[n - 1 - i] !== 3) return false;
  }
  return true;
}

const INTERIOR_G_TABLE = new Float64Array(32 * 32);
(() => {
  for (let u = 1; u <= FOLD_MAX_LOOP; u++) {
    for (let v = 1; u + v <= FOLD_MAX_LOOP; v++) {
      if (u + v < 3) continue;
      const h = FLAT_INTERIOR_H[u + v - 1];
      const s = FLAT_INTERIOR_S[u + v - 1] - FOLD_ASYM_FACTOR * Math.abs(u - v);
      INTERIOR_G_TABLE[(u << 5) | v] = h - FOLD_T * s;
    }
  }
})();

// Reusable scratch buffers for flat DP tables (sized dynamically for any oligo length).
let foldScratchCap = 0;
let foldDpValid = new Uint8Array(0);
let foldDpH = new Float64Array(0);
let foldDpS = new Float64Array(0);
let foldDpPairs = new Int32Array(0);
let foldDpHAlt = new Float64Array(0);
let foldDpSAlt = new Float64Array(0);
let foldDpPairsAlt = new Int32Array(0);
let foldDpIntValid = new Uint8Array(0);
let foldDpIntH = new Float64Array(0);
let foldDpIntS = new Float64Array(0);
let foldDpIntG = new Float64Array(0);
let foldRowCols = new Int32Array(0);

let foldSeqCap = 0;
let foldSeqA = new Uint8Array(0);
let foldSeqB = new Uint8Array(0);
let foldRowCounts = new Int32Array(0);
let foldExtH = new Float64Array(0);
let foldExtS = new Float64Array(0);
let foldExtPairs = new Int32Array(0);
let foldExtLastPaired = new Uint8Array(0);

function ensureFoldDpCap(cells: number): void {
  if (cells <= foldScratchCap) return;
  const next = Math.max(cells, foldScratchCap * 2, 4096);
  foldScratchCap = next;
  foldDpValid = new Uint8Array(next);
  foldDpH = new Float64Array(next);
  foldDpS = new Float64Array(next);
  foldDpPairs = new Int32Array(next);
  foldDpHAlt = new Float64Array(next);
  foldDpSAlt = new Float64Array(next);
  foldDpPairsAlt = new Int32Array(next);
  foldDpIntValid = new Uint8Array(next);
  foldDpIntH = new Float64Array(next);
  foldDpIntS = new Float64Array(next);
  foldDpIntG = new Float64Array(next);
  foldRowCols = new Int32Array(next);
}

function ensureFoldSeqCap(len: number): void {
  if (len <= foldSeqCap) return;
  const next = Math.max(len, foldSeqCap * 2, 128);
  foldSeqCap = next;
  foldSeqA = new Uint8Array(next);
  foldSeqB = new Uint8Array(next);
  foldRowCounts = new Int32Array(next);
  foldExtH = new Float64Array(next + 1);
  foldExtS = new Float64Array(next + 1);
  foldExtPairs = new Int32Array(next + 1);
  foldExtLastPaired = new Uint8Array(next + 1);
}

// Scalar output slots for allocation-free terminal-state and step queries.
let _endH = 0;
let _endS = 0;
let _stepH = 0;
let _stepS = 0;

/** Terminal mismatch or one/two dangling ends, with the closing AT penalty.
 * ba/bb are paired base codes (0..3); bx/by are outward neighbours (0..3 or 4 if absent).
 * Writes result into `_endH` / `_endS` to avoid object allocation.
 */
function foldEndCodes(ba: number, bx: number, bb: number, by: number, rc: number): void {
  const isAt = ba === 0 || ba === 3;
  const atH = isAt ? 2200 : 0;
  const atS = isAt ? 6.9 : 0;
  let bestH = atH;
  let bestS = atS;
  let bestTm = (atH + 200) / (atS - 5.7 + rc);

  if ((ba | bx | bb | by) < 4) {
    const tIdx = (ba << 6) | (bx << 4) | (bb << 2) | by;
    if (TERMINAL_HAS[tIdx]) {
      const ch = atH + TERMINAL_H[tIdx];
      const cs = atS + TERMINAL_S[tIdx];
      const tm = (ch + 200) / (cs - 5.7 + rc);
      if (ch - FOLD_T * cs <= 0 && tm > bestTm) {
        bestH = ch;
        bestS = cs;
        bestTm = tm;
      }
    }
  }

  if (bx + by !== 3) {
    let hasD3 = false;
    let i3 = 0;
    if ((ba | bx | bb) < 4) {
      i3 = (ba << 4) | (bx << 2) | bb;
      hasD3 = DANGLE3_HAS[i3] !== 0;
    }
    let hasD5 = false;
    let i5 = 0;
    if ((ba | bb | by) < 4) {
      i5 = (ba << 4) | (bb << 2) | by;
      hasD5 = DANGLE5_HAS[i5] !== 0;
    }
    if (hasD3 || hasD5) {
      const eh = (hasD3 ? DANGLE3_H[i3] : 0) + (hasD5 ? DANGLE5_H[i5] : 0);
      const es = (hasD3 ? DANGLE3_S[i3] : 0) + (hasD5 ? DANGLE5_S[i5] : 0);
      const ch = atH + eh;
      const cs = atS + es;
      const tm = (ch + 200) / (cs - 5.7 + rc);
      if (ch - FOLD_T * cs <= 0 && tm > bestTm) {
        bestH = ch;
        bestS = cs;
        bestTm = tm;
      }
    }
  }
  _endH = bestH;
  _endS = bestS;
}

/** Compute thermodynamic step between two Watson–Crick closing pairs into `_stepH`/`_stepS`.
 * Returns false when the step is undefined.
 */
function foldStepFlat(
  u: number,
  v: number,
  a1: number,
  a2: number,
  b1: number,
  b2: number,
  a1Next: number,
  b1Next: number,
  b2Prev: number,
  a2Prev: number,
): boolean {
  if (u === 0 && v === 0) {
    if ((a1 | a2 | b1 | b2) >= 4) return false;
    const idx = (a1 << 6) | (a2 << 4) | (b1 << 2) | b2;
    if (!STACK_HAS[idx]) return false;
    _stepH = STACK_H[idx];
    _stepS = STACK_S[idx];
    return true;
  }
  const uv = u + v;
  if (uv > FOLD_MAX_LOOP) return false;
  if (u === 0 || v === 0) {
    const bh = FLAT_BULGE_H[uv - 1];
    const bs = FLAT_BULGE_S[uv - 1];
    if (uv === 1) {
      if ((a1 | a2 | b1 | b2) >= 4) return false;
      const idx = (a1 << 6) | (a2 << 4) | (b1 << 2) | b2;
      if (!STACK_HAS[idx]) return false;
      _stepH = bh + STACK_H[idx];
      _stepS = bs + STACK_S[idx];
      return true;
    }
    const atCount = (a1 === 0 || a1 === 3 ? 1 : 0) + (a2 === 0 || a2 === 3 ? 1 : 0);
    _stepH = bh + 2200 * atCount;
    _stepS = bs + 6.9 * atCount;
    return true;
  }
  if (u === 1 && v === 1) {
    if ((a1 | a1Next | b1 | b1Next | b2 | b2Prev | a2 | a2Prev) >= 4) return false;
    const li = (a1 << 6) | (a1Next << 4) | (b1 << 2) | b1Next;
    const ri = (b2 << 6) | (b2Prev << 4) | (a2 << 2) | a2Prev;
    if (!MISMATCH_HAS[li] || !MISMATCH_HAS[ri]) return false;
    _stepH = MISMATCH_H[li] + MISMATCH_H[ri];
    _stepS = MISMATCH_S[li] + MISMATCH_S[ri];
    return true;
  }
  if ((a1 | a1Next | b1 | b1Next | b2 | b2Prev | a2 | a2Prev) >= 4) return false;
  const li = (a1 << 6) | (a1Next << 4) | (b1 << 2) | b1Next;
  const ri = (b2 << 6) | (b2Prev << 4) | (a2 << 2) | a2Prev;
  if (!INTERNAL_HAS[li] || !INTERNAL_HAS[ri]) return false;
  _stepH = FLAT_INTERIOR_H[uv - 1] + INTERNAL_H[li] + INTERNAL_H[ri];
  _stepS = FLAT_INTERIOR_S[uv - 1] + INTERNAL_S[li] + INTERNAL_S[ri] - FOLD_ASYM_FACTOR * Math.abs(u - v);
  return true;
}

/** thal uses an entropy salt correction, distinct from oligotm's Owczarzy Tm.
 * Oligo concentration affects terminal-state selection, but not ΔG itself.
 */
const DEFAULT_FOLD_CONDITIONS = (() => {
  const effective = 0.05 + 0.12 * Math.sqrt(Math.max(0, (0.0015 - 0.0006) * 1000));
  return { salt: 0.368 * Math.log(effective), rc: R_CAL * Math.log(50e-9 / 4) };
})();

function foldConditions(options?: TmOptions): { salt: number; rc: number } {
  if (!options) return DEFAULT_FOLD_CONDITIONS;
  const na = options.naConc ?? 0.05;
  const mg = options.mgConc ?? 0.0015;
  const dntp = options.dntpConc ?? 0.0006;
  const dna = options.primerConc ?? 50e-9;
  if (!Number.isFinite(na) || na < 0) throw new Error("naConc must be a nonnegative finite concentration");
  if (!Number.isFinite(mg) || mg < 0) throw new Error("mgConc must be a nonnegative finite concentration");
  if (!Number.isFinite(dntp) || dntp < 0) throw new Error("dntpConc must be a nonnegative finite concentration");
  if (!Number.isFinite(dna) || dna <= 0) throw new Error("primerConc must be a positive finite concentration");
  const effective = na + 0.12 * Math.sqrt(Math.max(0, (mg - dntp) * 1000));
  if (effective <= 0) throw new Error("monovalent or free Mg2+ concentration must be positive");
  return { salt: 0.368 * Math.log(effective), rc: R_CAL * Math.log(dna / 4) };
}
/** Structure Tm uses thal's entropy salt correction, not the duplex Owczarzy
 * correction. Negative Tms are meaningful; zero means no predicted structure.
 * ΔG is in kcal/mol at 37 °C. */
export interface PrimerStructure { tm: number; dg: number }
const NO_PRIMER_STRUCTURE: PrimerStructure = { tm: 0, dg: 0 };
function foldResultScalars(h: number, s: number, salt: number, rc: number, saltPairs: number): PrimerStructure {
  const entropy = s + saltPairs * salt;
  return {
    tm: h / (entropy + rc) - 273.15,
    dg: ((h - FOLD_T * s) - FOLD_T * saltPairs * salt) / 1000,
  };
}

/** Bound quadratic live structure work; longer oligos still support Tm and PCR. */
export const MAX_LIVE_PRIMER_STRUCTURE_LENGTH = 80;

/** ΔG at 37°C, kcal/mol, for the strongest homodimer. Warning threshold: < -6. */
export function selfDimerDeltaG(seq: string, options?: TmOptions): number {
  return crossDimerDeltaG(seq, seq, options);
}

/** ΔG at 37°C, kcal/mol, for heterodimers. Watson–Crick paired anchors can
 * enclose mismatches, internal loops or bulges. H/S states use SantaLucia &
 * Hicks parameters; the DP compares unsalted free energies, then applies the
 * thal entropy salt correction to the selected structure. Warning: < -6.
 */
export function crossDimerDeltaG(seq1: string, seq2: string, options?: TmOptions): number {
  return crossDimerThermodynamics(seq1, seq2, options).dg;
}

interface DirectionalPrimerStructure extends PrimerStructure { tracebackPairs: number }

const R_CAL_LN4 = R_CAL * Math.log(4);

/** One directional traversal of the thal bimolecular DP over flat TypedArrays.
 * Terminal-mismatch states can prune a different, shorter duplex after the
 * strands are swapped, so the public result reconciles both traversals below.
 */
function crossDimerThermodynamicsDirectional(
  seq1: string,
  seq2: string,
  conditions: { salt: number; rc: number },
): DirectionalPrimerStructure {
  const nA = seq1.length;
  const nB = seq2.length;
  if (nA === 0 || nB === 0) return { tm: 0, dg: 0, tracebackPairs: 0 };
  ensureFoldSeqCap(Math.max(nA, nB));
  ensureFoldDpCap(nA * nB);
  const ac = foldSeqA;
  const bc = foldSeqB;
  encodeFoldSeq(seq1, ac, false);
  encodeFoldSeq(seq2, bc, true);
  const salt = conditions.salt;
  const symmetric = isEncodedSelfComplementary(ac, nA) && isEncodedSelfComplementary(bc, nB);
  const rc = conditions.rc + (symmetric ? R_CAL_LN4 : 0);

  const valid = foldDpValid;
  const dpH = foldDpH;
  const dpS = foldDpS;
  const dpP = foldDpPairs;
  const dpIntValid = foldDpIntValid;
  const dpIntH = foldDpIntH;
  const dpIntS = foldDpIntS;
  const dpIntG = foldDpIntG;
  const rowCols = foldRowCols;
  const rowCounts = foldRowCounts;
  valid.fill(0, 0, nA * nB);
  rowCounts.fill(0, 0, nA);

  let hasBest = false;
  let bestH = 0;
  let bestS = 0;
  let bestP = 0;
  let bestG = Infinity;

  for (let i = 0; i < nA; i++) {
    const ai = ac[i];
    if (ai >= 4) continue;
    const aiPrev = i > 0 ? ac[i - 1] : 4;
    const aiNext = i + 1 < nA ? ac[i + 1] : 4;
    const rowOff = i * nB;
    const uMax = i < FOLD_MAX_LOOP ? i : FOLD_MAX_LOOP;
    let rowCount = 0;

    for (let j = 0; j < nB; j++) {
      const bj = bc[j];
      if (ai + bj !== 3) continue;
      const bjPrev = j > 0 ? bc[j - 1] : 4;
      const bjNext = j + 1 < nB ? bc[j + 1] : 4;

      foldEndCodes(bj, bjPrev, ai, aiPrev, rc);
      let stateH = _endH;
      let stateS = _endS;
      let stateP = 1;

      foldEndCodes(ai, aiNext, bj, bjNext, rc);
      const endH = _endH;
      const endS = _endS;

      // Extending a stack uses the melting ratio (thal's maxTM recurrence).
      if (i > 0 && j > 0) {
        const prevIdx = (i - 1) * nB + j - 1;
        if (valid[prevIdx]) {
          const sIdx = (aiPrev << 6) | (ai << 4) | (bjPrev << 2) | bj;
          if (STACK_HAS[sIdx]) {
            const nextH = dpH[prevIdx] + STACK_H[sIdx];
            const nextS = dpS[prevIdx] + STACK_S[sIdx];
            const rNext = (nextH + endH + 200) / (nextS + endS - 5.7 + rc);
            const rState = (stateH + endH + 200) / (stateS + endS - 5.7 + rc);
            if (rNext > rState) {
              stateH = nextH;
              stateS = nextS;
              stateP = dpP[prevIdx] + 1;
            }
          }
        }
      }

      // Precompute right-closing internal loop term once per (i, j).
      let hasRightInt = false;
      let rightIntH = 0;
      let rightIntS = 0;
      let rightIntG = 0;
      if (i > 0 && j > 0 && (bjPrev | aiPrev) < 4) {
        const ri = (bj << 6) | (bjPrev << 4) | (ai << 2) | aiPrev;
        if (INTERNAL_HAS[ri]) {
          hasRightInt = true;
          rightIntH = INTERNAL_H[ri];
          rightIntS = INTERNAL_S[ri];
          rightIntG = rightIntH - FOLD_T * rightIntS;
        }
      }

      let stateG = stateH - FOLD_T * stateS;
      for (let u = 0; u <= uMax; u++) {
        const k = i - u - 1;
        if (k < 0) break;
        const kCount = rowCounts[k];
        if (kCount === 0) continue;
        const kRow = k * nB;
        const ak = ac[k];
        const akNext = ac[k + 1];
        const lMin = j - 1 - (FOLD_MAX_LOOP - u);
        for (let c = kCount - 1; c >= 0; c--) {
          const l = rowCols[kRow + c];
          if (l >= j) continue;
          if (l < lMin) break;
          const v = j - l - 1;
          if (u === 0 && v === 0) continue;
          const prevIdx = kRow + l;
          const uv = u + v;
          if (u >= 1 && v >= 1 && uv >= 3) {
            if (!hasRightInt || !dpIntValid[prevIdx]) continue;
            if (dpIntG[prevIdx] + rightIntG + INTERIOR_G_TABLE[(u << 5) | v] >= stateG + 1e-6) continue;
            const nextH = dpH[prevIdx] + (FLAT_INTERIOR_H[uv - 1] + dpIntH[prevIdx] + rightIntH);
            const nextS = dpS[prevIdx] + (FLAT_INTERIOR_S[uv - 1] + dpIntS[prevIdx] + rightIntS - FOLD_ASYM_FACTOR * Math.abs(u - v));
            const nextG = nextH - FOLD_T * nextS;
            if (nextG < stateG) {
              stateH = nextH;
              stateS = nextS;
              stateP = dpP[prevIdx] + 1;
              stateG = nextG;
            }
          } else {
            if (!foldStepFlat(u, v, ak, ai, bc[l], bj, akNext, bc[l + 1], bjPrev, aiPrev)) continue;
            const nextH = dpH[prevIdx] + _stepH;
            const nextS = dpS[prevIdx] + _stepS;
            const nextG = nextH - FOLD_T * nextS;
            if (nextG < stateG) {
              stateH = nextH;
              stateS = nextS;
              stateP = dpP[prevIdx] + 1;
              stateG = nextG;
            }
          }
        }
      }

      const cell = rowOff + j;
      valid[cell] = 1;
      dpH[cell] = stateH;
      dpS[cell] = stateS;
      dpP[cell] = stateP;
      rowCols[rowOff + rowCount++] = j;
      if ((aiNext | bjNext) < 4) {
        const li = (ai << 6) | (aiNext << 4) | (bj << 2) | bjNext;
        if (INTERNAL_HAS[li]) {
          dpIntValid[cell] = 1;
          dpIntH[cell] = INTERNAL_H[li];
          dpIntS[cell] = INTERNAL_S[li];
          dpIntG[cell] = (stateH + INTERNAL_H[li]) - FOLD_T * (stateS + INTERNAL_S[li]);
        } else {
          dpIntValid[cell] = 0;
        }
      } else {
        dpIntValid[cell] = 0;
      }

      const compH = 200 + (stateH + endH);
      const compS = -5.7 + (stateS + endS);
      const compG = compH - FOLD_T * compS;
      if (!hasBest || compG < bestG) {
        hasBest = true;
        bestH = compH;
        bestS = compS;
        bestP = stateP;
        bestG = compG;
      }
    }
    rowCounts[i] = rowCount;
  }

  if (!hasBest) return { tm: 0, dg: 0, tracebackPairs: 0 };
  const res = foldResultScalars(bestH, bestS, salt, rc, bestP - 1);
  return { tm: res.tm, dg: res.dg, tracebackPairs: bestP };
}

/** Primer3-compatible bimolecular thermodynamic prediction (including
 * mismatches, bulges and ends), using SantaLucia & Hicks (2004) at the same
 * concentrations as the primer Tm.
 *
 * A heterodimer is the same physical duplex whichever primer is supplied
 * first. The directional terminal-state recurrence can emit a truncated
 * terminal-mismatch traceback after a strand swap. That shorter traceback is
 * the traversal artifact being corrected, not a second physical structure to
 * rank by its apparent ΔG. Primer3 retains the complete traceback (more paired
 * bases); only equally complete tracebacks are ranked by lower free energy.
 * This reconciliation makes Tm, ΔG, warnings and pair ranking invariant to
 * argument order and matches Primer3's symmetric result.
 */
export function crossDimerThermodynamics(seq1: string, seq2: string, options?: TmOptions): PrimerStructure {
  const conditions = foldConditions(options);
  const forward = crossDimerThermodynamicsDirectional(seq1, seq2, conditions);
  if (seq1 === seq2 || seq1.toUpperCase() === seq2.toUpperCase()) {
    return { tm: forward.tm, dg: forward.dg };
  }
  const reverse = crossDimerThermodynamicsDirectional(seq2, seq1, conditions);
  const selected = reverse.tracebackPairs > forward.tracebackPairs
    || (reverse.tracebackPairs === forward.tracebackPairs && reverse.dg < forward.dg)
    || (reverse.tracebackPairs === forward.tracebackPairs && reverse.dg === forward.dg && reverse.tm > forward.tm)
    ? reverse : forward;
  return { tm: selected.tm, dg: selected.dg };
}

export function selfDimerThermodynamics(seq: string, options?: TmOptions): PrimerStructure {
  const conditions = foldConditions(options);
  const res = crossDimerThermodynamicsDirectional(seq, seq, conditions);
  return { tm: res.tm, dg: res.dg };
}

/** ΔG at 37°C, kcal/mol, for intramolecular folding. Stems may contain
 * mismatches/bulges; loop closure uses size-dependent and tri/tetraloop data.
 * No artificial minimum stem length or 8-base maximum hairpin loop. Warning: < -2.
 */
export function hairpinDeltaG(seq: string, options?: TmOptions): number {
  // Keep ΔG preference scoring separate from structure clearance, which uses
  // the Tm calculation below.
  return foldHairpin(seq, options, true).dg;
}

export function hairpinThermodynamics(seq: string, options?: TmOptions): PrimerStructure {
  return foldHairpin(seq, options, false);
}

/** Exterior multi-hairpin DP pass over flat hairpin DP arrays. */
function runHairpinExterior(
  ac: Uint8Array,
  n: number,
  valid: Uint8Array,
  dpH: Float64Array,
  dpS: Float64Array,
  dpP: Int32Array,
): { h: number; s: number; pairs: number; lastPaired: boolean } {
  const extH = foldExtH;
  const extS = foldExtS;
  const extP = foldExtPairs;
  const extLast = foldExtLastPaired;
  extH[0] = 0;
  extS[0] = 0;
  extP[0] = 0;
  extLast[0] = 0;

  for (let end = 1; end <= n; end++) {
    let bestH = extH[end - 1];
    let bestS = extS[end - 1];
    let bestP = extP[end - 1];
    let bestLast = extLast[end - 1];
    const j = end - 1;
    const aj = ac[j];
    const isEndN = end === n ? 1 : 0;
    const innerEnd = j - 1;
    const aInnerEnd = innerEnd >= 0 ? ac[innerEnd] : 4;

    const tryAccept = (
      stH: number,
      stS: number,
      stP: number,
      termH: number,
      termS: number,
      before: number,
      lastPaired: number,
    ): void => {
      let nextH = stH + termH;
      let nextS = stS + termS;
      let nextP = stP;
      if (extS[before] < 0) {
        nextH += extH[before];
        nextS += extS[before];
        nextP += extP[before];
      }
      if (nextH <= 0 && nextS < 0 && nextH - FOLD_T * nextS < 0
        && (bestS === 0 || nextH / nextS > bestH / bestS)) {
        bestH = nextH;
        bestS = nextS;
        bestP = nextP;
        bestLast = lastPaired;
      }
    };

    const iLimit = end - 4;
    for (let i = 0; i < iLimit; i++) {
      const ai = ac[i];
      if (ai >= 4) continue;
      const isAt = ai === 0 || ai === 3;
      const atH = isAt ? 2200 : 0;
      const atS = isAt ? 6.9 : 0;
      const rowOff = i * n;

      const stIdx = rowOff + j;
      if (valid[stIdx]) {
        const stH = dpH[stIdx];
        const stS = dpS[stIdx];
        const stP = dpP[stIdx];
        tryAccept(stH, stS, stP, atH, atS, i, isEndN);
        if (i > 0) {
          const aiPrev = ac[i - 1];
          if ((aj | aiPrev) < 4) {
            const d5Idx = (aj << 4) | (ai << 2) | aiPrev;
            if (DANGLE5_HAS[d5Idx]) {
              tryAccept(stH, stS, stP, atH + DANGLE5_H[d5Idx], atS + DANGLE5_S[d5Idx], i - 1, isEndN);
            }
          }
        }
      }

      if (innerEnd >= 0) {
        const inIdx = rowOff + innerEnd;
        if (valid[inIdx]) {
          const inH = dpH[inIdx];
          const inS = dpS[inIdx];
          const inP = dpP[inIdx];
          if ((aInnerEnd | aj) < 4) {
            const d3Idx = (aInnerEnd << 4) | (aj << 2) | ai;
            if (DANGLE3_HAS[d3Idx]) {
              tryAccept(inH, inS, inP, atH + DANGLE3_H[d3Idx], atS + DANGLE3_S[d3Idx], i, 0);
            }
            if (i > 0) {
              const aiPrev = ac[i - 1];
              if (aiPrev < 4) {
                const mmIdx = (aInnerEnd << 6) | (aj << 4) | (ai << 2) | aiPrev;
                if (TERMINAL_HAS[mmIdx]) {
                  tryAccept(inH, inS, inP, atH + TERMINAL_H[mmIdx], atS + TERMINAL_S[mmIdx], i - 1, 0);
                }
              }
            }
          }
        }
      }
    }

    extH[end] = bestH;
    extS[end] = bestS;
    extP[end] = bestP;
    extLast[end] = bestLast;
  }

  return { h: extH[n], s: extS[n], pairs: extP[n], lastPaired: extLast[n] !== 0 };
}

function foldHairpin(seq: string, options: TmOptions | undefined, legacy: boolean): PrimerStructure {
  const n = seq.length;
  const { salt } = foldConditions(options);
  if (n < 5) return NO_PRIMER_STRUCTURE;
  ensureFoldSeqCap(n);
  ensureFoldDpCap(n * n);
  const ac = foldSeqA;
  encodeFoldSeq(seq, ac, false);

  const valid = foldDpValid;
  const dpH = foldDpH;
  const dpS = foldDpS;
  const dpP = foldDpPairs;
  valid.fill(0, 0, n * n);

  const initStemRatio = legacy ? -Infinity : 0;

  for (let j = 4; j < n; j++) {
    const aj = ac[j];
    if (aj >= 4) continue;
    const ajPrev = ac[j - 1];
    for (let i = j - 4; i >= 0; i--) {
      const ai = ac[i];
      if (ai + aj !== 3) continue;
      const size = j - i - 1;
      const hpIdx = (size < 30 ? size : 30) - 1;
      let stateH = FLAT_HAIRPIN_H[hpIdx];
      let stateS = FLAT_HAIRPIN_S[hpIdx];
      if (size === 3) {
        if (ai === 0 || ai === 3) {
          stateH += 2200;
          stateS += 6.9;
        }
        const b1 = ac[i + 1], b2 = ac[i + 2], b3 = ac[i + 3];
        if ((b1 | b2 | b3) < 4) {
          const triIdx = (ai << 8) | (b1 << 6) | (b2 << 4) | (b3 << 2) | aj;
          if (TRILOOP_HAS[triIdx]) {
            stateH += TRILOOP_H[triIdx];
            stateS += TRILOOP_S[triIdx];
          }
        }
      } else {
        const aiNext = ac[i + 1];
        if ((aiNext | ajPrev) < 4) {
          const tIdx = (ai << 6) | (aiNext << 4) | (aj << 2) | ajPrev;
          if (TERMINAL_HAS[tIdx]) {
            stateH += TERMINAL_H[tIdx];
            stateS += TERMINAL_S[tIdx];
          }
        }
        if (size === 4) {
          const b1 = ac[i + 1], b2 = ac[i + 2], b3 = ac[i + 3], b4 = ac[i + 4];
          if ((b1 | b2 | b3 | b4) < 4) {
            const tetIdx = (ai << 10) | (b1 << 8) | (b2 << 6) | (b3 << 4) | (b4 << 2) | aj;
            if (TETRALOOP_HAS[tetIdx]) {
              stateH += TETRALOOP_H[tetIdx];
              stateS += TETRALOOP_S[tetIdx];
            }
          }
        }
      }

      let stateP = 1;
      const aiNext = ac[i + 1];
      let hasStem = false;
      let stemH = 0;
      let stemS = 0;
      let stemP = 0;
      let stemRatio = initStemRatio;

      const uLimit = Math.min(FOLD_MAX_LOOP, j - i - 5);
      for (let u = 0; u <= uLimit; u++) {
        const k = i + u + 1;
        const ak = ac[k];
        if (ak >= 4) continue;
        const kRow = k * n;
        const akPrev = ac[k - 1];
        const vLimit = Math.min(FOLD_MAX_LOOP - u, j - k - 5);
        for (let v = 0; v <= vLimit; v++) {
          const l = j - v - 1;
          const kl = kRow + l;
          if (!valid[kl]) continue;
          if (!foldStepFlat(u, v, ai, ak, aj, ac[l], aiNext, ajPrev, ac[l + 1], akPrev)) continue;
          const nextH = dpH[kl] + _stepH;
          const nextS = dpS[kl] + _stepS;
          const ratio = nextH / nextS;
          // An uninitialized stem has melting ratio zero. A negative ratio
          // (e.g. positive loop entropy) cannot seed an extended stem.
          if (ratio > stemRatio) {
            hasStem = true;
            stemH = nextH;
            stemS = nextS;
            stemP = dpP[kl] + 1;
            stemRatio = ratio;
          }
        }
      }

      if (hasStem && (stemH - FOLD_T * stemS) < (stateH - FOLD_T * stateS)) {
        stateH = stemH;
        stateS = stemS;
        stateP = stemP;
      }
      const cell = i * n + j;
      valid[cell] = 1;
      dpH[cell] = stateH;
      dpS[cell] = stateS;
      dpP[cell] = stateP;
    }
  }

  const result = runHairpinExterior(ac, n, valid, dpH, dpS, dpP);
  // Primer3's hairpin traceback excludes the final nucleotide when counting
  // salt-corrected phosphates, then uses integer division by two. Match this
  // convention explicitly (one fewer step when that nucleotide is paired).
  return result.pairs
    ? foldResultScalars(result.h, result.s, salt, 0, result.pairs - 1 - Number(!legacy && result.lastPaired))
    : NO_PRIMER_STRUCTURE;
}

/** Single-pass dual hairpin evaluation returning both `hairpinDeltaG` (legacy=true)
 * and `hairpinThermodynamics` (legacy=false) while sharing all loop/step lookups.
 */
function foldHairpinDual(seq: string, options?: TmOptions): { legacyDg: number; modern: PrimerStructure } {
  const n = seq.length;
  const { salt } = foldConditions(options);
  if (n < 5) return { legacyDg: 0, modern: NO_PRIMER_STRUCTURE };
  const cells = n * n;
  ensureFoldSeqCap(n);
  ensureFoldDpCap(cells);
  const ac = foldSeqA;
  encodeFoldSeq(seq, ac, false);

  const valid = foldDpValid;
  const dp0H = foldDpH;
  const dp0S = foldDpS;
  const dp0P = foldDpPairs;
  const dp1H = foldDpHAlt;
  const dp1S = foldDpSAlt;
  const dp1P = foldDpPairsAlt;
  valid.fill(0, 0, cells);

  let diverged = false;

  for (let j = 4; j < n; j++) {
    const aj = ac[j];
    if (aj >= 4) continue;
    const ajPrev = ac[j - 1];
    for (let i = j - 4; i >= 0; i--) {
      const ai = ac[i];
      if (ai + aj !== 3) continue;
      const size = j - i - 1;
      const hpIdx = (size < 30 ? size : 30) - 1;
      let baseH = FLAT_HAIRPIN_H[hpIdx];
      let baseS = FLAT_HAIRPIN_S[hpIdx];
      if (size === 3) {
        if (ai === 0 || ai === 3) {
          baseH += 2200;
          baseS += 6.9;
        }
        const b1 = ac[i + 1], b2 = ac[i + 2], b3 = ac[i + 3];
        if ((b1 | b2 | b3) < 4) {
          const triIdx = (ai << 8) | (b1 << 6) | (b2 << 4) | (b3 << 2) | aj;
          if (TRILOOP_HAS[triIdx]) {
            baseH += TRILOOP_H[triIdx];
            baseS += TRILOOP_S[triIdx];
          }
        }
      } else {
        const aiNext = ac[i + 1];
        if ((aiNext | ajPrev) < 4) {
          const tIdx = (ai << 6) | (aiNext << 4) | (aj << 2) | ajPrev;
          if (TERMINAL_HAS[tIdx]) {
            baseH += TERMINAL_H[tIdx];
            baseS += TERMINAL_S[tIdx];
          }
        }
        if (size === 4) {
          const b1 = ac[i + 1], b2 = ac[i + 2], b3 = ac[i + 3], b4 = ac[i + 4];
          if ((b1 | b2 | b3 | b4) < 4) {
            const tetIdx = (ai << 10) | (b1 << 8) | (b2 << 6) | (b3 << 4) | (b4 << 2) | aj;
            if (TETRALOOP_HAS[tetIdx]) {
              baseH += TETRALOOP_H[tetIdx];
              baseS += TETRALOOP_S[tetIdx];
            }
          }
        }
      }

      const aiNext = ac[i + 1];
      let hasStem0 = false;
      let stem0H = 0, stem0S = 0, stem0P = 0, stem0Ratio = 0;
      let hasStem1 = false;
      let stem1H = 0, stem1S = 0, stem1P = 0, stem1Ratio = -Infinity;

      const uLimit = Math.min(FOLD_MAX_LOOP, j - i - 5);
      for (let u = 0; u <= uLimit; u++) {
        const k = i + u + 1;
        const ak = ac[k];
        if (ak >= 4) continue;
        const kRow = k * n;
        const akPrev = ac[k - 1];
        const vLimit = Math.min(FOLD_MAX_LOOP - u, j - k - 5);
        for (let v = 0; v <= vLimit; v++) {
          const l = j - v - 1;
          const kl = kRow + l;
          if (!valid[kl]) continue;
          if (!foldStepFlat(u, v, ai, ak, aj, ac[l], aiNext, ajPrev, ac[l + 1], akPrev)) continue;
          const sh = _stepH;
          const ss = _stepS;

          const n0H = dp0H[kl] + sh;
          const n0S = dp0S[kl] + ss;
          const r0 = n0H / n0S;
          if (r0 > stem0Ratio) {
            hasStem0 = true;
            stem0H = n0H;
            stem0S = n0S;
            stem0P = dp0P[kl] + 1;
            stem0Ratio = r0;
          }

          if (!diverged) {
            if (r0 > stem1Ratio) {
              hasStem1 = true;
              stem1H = n0H;
              stem1S = n0S;
              stem1P = dp0P[kl] + 1;
              stem1Ratio = r0;
            }
          } else {
            const n1H = dp1H[kl] + sh;
            const n1S = dp1S[kl] + ss;
            const r1 = n1H / n1S;
            if (r1 > stem1Ratio) {
              hasStem1 = true;
              stem1H = n1H;
              stem1S = n1S;
              stem1P = dp1P[kl] + 1;
              stem1Ratio = r1;
            }
          }
        }
      }

      const baseG = baseH - FOLD_T * baseS;
      let s0H = baseH, s0S = baseS, s0P = 1;
      if (hasStem0 && (stem0H - FOLD_T * stem0S) < baseG) {
        s0H = stem0H;
        s0S = stem0S;
        s0P = stem0P;
      }
      let s1H = baseH, s1S = baseS, s1P = 1;
      if (hasStem1 && (stem1H - FOLD_T * stem1S) < baseG) {
        s1H = stem1H;
        s1S = stem1S;
        s1P = stem1P;
      }

      const cell = i * n + j;
      valid[cell] = 1;
      dp0H[cell] = s0H;
      dp0S[cell] = s0S;
      dp0P[cell] = s0P;

      if (!diverged && (s0H !== s1H || s0S !== s1S || s0P !== s1P)) {
        dp1H.set(dp0H.subarray(0, cells));
        dp1S.set(dp0S.subarray(0, cells));
        dp1P.set(dp0P.subarray(0, cells));
        diverged = true;
      }
      if (diverged) {
        dp1H[cell] = s1H;
        dp1S[cell] = s1S;
        dp1P[cell] = s1P;
      }
    }
  }

  const res0 = runHairpinExterior(ac, n, valid, dp0H, dp0S, dp0P);
  const modern = res0.pairs
    ? foldResultScalars(res0.h, res0.s, salt, 0, res0.pairs - 1 - Number(res0.lastPaired))
    : NO_PRIMER_STRUCTURE;

  if (!diverged) {
    const legacyDg = res0.pairs
      ? foldResultScalars(res0.h, res0.s, salt, 0, res0.pairs - 1).dg
      : 0;
    return { legacyDg, modern };
  }

  const res1 = runHairpinExterior(ac, n, valid, dp1H, dp1S, dp1P);
  const legacyDg = res1.pairs
    ? foldResultScalars(res1.h, res1.s, salt, 0, res1.pairs - 1).dg
    : 0;
  return { legacyDg, modern };
}

// ────────────────────────────────────────────────────────────────────────────
// Primer quality score
// ────────────────────────────────────────────────────────────────────────────

interface CheapPrimerMetrics {
  readonly upper: string;
  readonly tm: number;
  readonly gc: number;
  readonly gcClamp: number;
  readonly length: number;
  readonly baseScore: number;
  readonly baseWarnings: readonly string[];
  readonly advisories: readonly string[];
  readonly baseWithinLimits: boolean;
  readonly scoreUpperBound: number;
}

function isUpperAcgtRange(seq: string, start: number, end: number): boolean {
  for (let i = start; i < end; i++) {
    const c = seq.charCodeAt(i);
    if (c !== 65 && c !== 67 && c !== 71 && c !== 84) return false;
  }
  return end > start;
}

function hasHomopolymer6(upper: string): boolean {
  let run = 0;
  let prev = -1;
  for (let i = 0; i < upper.length; i++) {
    const c = upper.charCodeAt(i);
    if (c === 65 || c === 67 || c === 71 || c === 84) {
      if (c === prev) {
        if (++run >= 6) return true;
      } else {
        prev = c;
        run = 1;
      }
    } else {
      prev = -1;
      run = 0;
    }
  }
  return false;
}

function computeCheapPrimerMetrics(upper: string, options?: PrimerScoreOptions): CheapPrimerMetrics {
  const targetTm = options?.targetTm ?? PRIMER_DESIGN_DEFAULTS.targetTm;
  const tmTol = options?.targetTmTolerance ?? PRIMER_DESIGN_DEFAULTS.tmTolerance;
  const minGcClampTarget = options?.minGcClamp ?? 0;
  const maxGcClampTarget = options?.maxGcClamp ?? 5;
  const minGcFrac = options?.minGc ?? PRIMER_DESIGN_DEFAULTS.minGc;
  const maxGcFrac = options?.maxGc ?? PRIMER_DESIGN_DEFAULTS.maxGc;
  const minLen = options?.minLength ?? PRIMER_DESIGN_DEFAULTS.minLength;
  const maxLen = options?.maxLength ?? PRIMER_DESIGN_DEFAULTS.maxLength;

  let tm: number;
  try {
    tm = tmNearestNeighbor(upper);
  } catch {
    tm = NaN;
  }

  const length = upper.length;
  let gcCount = 0;
  for (let i = 0; i < length; i++) {
    const c = upper.charCodeAt(i);
    if (c === 71 || c === 67) gcCount++;
  }
  const gc = length > 0 ? ((gcCount / length) * 100) / 100 : 0;
  const clamp = gcClamp(upper);

  let score = 100;
  const warnings: string[] = [];
  const advisories: string[] = [];

  // Tm penalty
  if (!isNaN(tm)) {
    const distance = Math.abs(tm - targetTm);
    // Widening a limit must not make an off-target Tm optimal.
    score -= distance + 9 * Math.max(0, distance - tmTol);
    if (distance > tmTol) {
      warnings.push(
        `Tm is ${Math.abs(tm - targetTm).toFixed(1)} °C ${tm > targetTm ? "above" : "below"} the ${targetTm} °C target`,
      );
    } else if (distance > 2) {
      advisories.push(`Tm ${tm.toFixed(1)} °C (optimum ${targetTm} °C)`);
    }
  }

  // GC content penalty
  const gcLow = Math.max(0, minGcFrac - gc);
  const gcHigh = Math.max(0, gc - maxGcFrac);
  score -= 20 * Math.abs(gc - 0.50);
  if (gcLow > 0 || gcHigh > 0) {
    const pct = (gc * 100).toFixed(0);
    warnings.push(
      `GC content ${pct}% is outside the ${(minGcFrac * 100).toFixed(0)}–${(maxGcFrac * 100).toFixed(0)}% range`,
    );
  } else if (gc < 0.40 || gc > 0.60) {
    advisories.push(`GC ${(gc * 100).toFixed(0)}% (preferred 40–60%; optimum 50%)`);
  }

  // Prefer 1–3 G/C bases in the last five; absence/excess alone is not failure.
  score -= 5 * (Math.max(0, 1 - clamp) + Math.max(0, clamp - 3));
  const clampLow = Math.max(0, minGcClampTarget - clamp);
  if (clampLow > 0) {
    warnings.push(`GC clamp ${clamp} is below minimum ${minGcClampTarget}`);
  }

  // GC clamp too high
  const clampHigh = Math.max(0, clamp - maxGcClampTarget);
  if (clampHigh > 0) {
    warnings.push(`GC clamp ${clamp} exceeds maximum ${maxGcClampTarget}`);
  }
  if (clampLow === 0 && clampHigh === 0 && (clamp < 1 || clamp > 3)) {
    advisories.push(`3′ GC count ${clamp}/5 (preferred 1–3)`);
  }

  // Length too short
  const lenShort = Math.max(0, minLen - length);
  if (lenShort > 0) {
    score -= 3 * lenShort;
    warnings.push(`Primer length ${length} bp is below minimum ${minLen} bp`);
  }

  // Length too long
  const lenLong = Math.max(0, length - maxLen);
  if (lenLong > 0) {
    score -= 3 * lenLong;
    warnings.push(`Primer length ${length} bp exceeds maximum ${maxLen} bp`);
  }

  // Primer3's MAX_POLY_X=5: a long run is a sequence risk, not a preference.
  if (hasHomopolymer6(upper)) {
    score -= 15;
    warnings.push("Homopolymer run exceeds 5 bases");
  }

  // Preferences never cause failure. ΔG warnings carry soft score penalties;
  // structural clearance uses Tm independently of those scores.
  const baseWithinLimits = Number.isFinite(tm) && warnings.length === 0;
  const scoreUpperBound = Math.max(0, Math.min(100, score));

  return {
    upper,
    tm,
    gc,
    gcClamp: clamp,
    length,
    baseScore: score,
    baseWarnings: warnings,
    advisories,
    baseWithinLimits,
    scoreUpperBound,
  };
}

function completePrimerQuality(cheap: CheapPrimerMetrics, ordered: string): PrimerQuality {
  let score = cheap.baseScore;
  const warnings = cheap.baseWarnings.slice();
  const advisories = cheap.advisories.slice();
  let withinLimits = cheap.baseWithinLimits;

  // Self-dimer check
  const selfDimer = selfDimerThermodynamics(ordered);
  const selfDimerDG = selfDimer.dg;
  // Apply the ranking penalty independently of the shared display threshold.
  if (selfDimerDG < -6) score -= 15;
  if (selfDimerDG <= PRIMER_DG_WARNING.selfDimer) {
    warnings.push(`Strong self-dimer (\u0394G = ${selfDimerDG.toFixed(1)} kcal/mol)`);
  }

  // Hairpin check (single-pass DP for ΔG score and structure Tm)
  const hairpinDual = foldHairpinDual(ordered);
  const hairpinDG = hairpinDual.legacyDg;
  if (hairpinDG < -2) score -= 10;
  if (hairpinDG <= PRIMER_DG_WARNING.hairpin) {
    warnings.push(`Potential hairpin (\u0394G = ${hairpinDG.toFixed(1)} kcal/mol)`);
  }

  const hairpinTm = hairpinDual.modern.tm;
  const selfDimerTm = selfDimer.tm;
  if (hairpinTm > PRIMER_STRUCTURE_TM_LIMIT) {
    withinLimits = false;
    const shownTm = Number(hairpinTm.toFixed(1)) > PRIMER_STRUCTURE_TM_LIMIT
      ? hairpinTm.toFixed(1)
      : hairpinTm.toFixed(2);
    warnings.push(`Hairpin Tm ${shownTm} °C exceeds the ${PRIMER_STRUCTURE_TM_LIMIT} °C limit.`);
  }
  if (selfDimerTm > PRIMER_STRUCTURE_TM_LIMIT) {
    withinLimits = false;
    const shownTm = Number(selfDimerTm.toFixed(1)) > PRIMER_STRUCTURE_TM_LIMIT
      ? selfDimerTm.toFixed(1)
      : selfDimerTm.toFixed(2);
    warnings.push(`Self-dimer Tm ${shownTm} °C exceeds the ${PRIMER_STRUCTURE_TM_LIMIT} °C limit.`);
  }

  // Clamp score to [0, 100]
  score = Math.max(0, Math.min(100, score));

  return {
    tm: cheap.tm,
    gc: cheap.gc,
    gcClamp: cheap.gcClamp,
    length: cheap.length,
    score,
    warnings,
    advisories,
    withinLimits,
    selfDimerDG,
    hairpinDG,
    selfDimerTm,
    hairpinTm,
  };
}

/**
 * Score a primer sequence on a 0–100 scale using weighted soft penalties.
 * Higher is better. seq is the annealing arm; orderedSequence, when supplied,
 * is the complete oligo used for hairpin and self-dimer scoring only.
 */
export function scorePrimer(
  seq: string,
  options?: PrimerScoreOptions,
  orderedSequence: string = seq,
): PrimerQuality {
  const upper = seq.toUpperCase();
  // Tm, GC, clamp, length and specificity describe the annealing arm. Folds
  // must include every ordered base, including any non-annealing 5′ tail.
  const ordered = orderedSequence.toUpperCase();
  return completePrimerQuality(computeCheapPrimerMetrics(upper, options), ordered);
}

// ────────────────────────────────────────────────────────────────────────────
// Specificity scoring
// ────────────────────────────────────────────────────────────────────────────

export interface SpecificityOptions {
  topology?: "linear" | "circular";
  /** 1-based start on the forward template and primer orientation. */
  intendedSite?: { start: number; strand: 1 | -1 };
  /** Number of 3'-end bases that must match to be a "dangerous" off-target. Default 2. */
  minMismatchesAtEnd3?: number;
}

export interface PrimerSpecificity {
  /** 0–100; 100 means no additional dangerous hits in this template. */
  score: number;
  /** Additional ≤3-mismatch hits whose 3' terminal bases match, or may match an ambiguity code. */
  dangerousOffTargets: number;
  /** Whether an exact intended binding site was found and excluded once. */
  intendedTargetFound: boolean;
}

/**
 * Score the specificity of a primer against a template.
 *
 * Scans both strands of the template for all positions that match the primer
 * with ≤ 3 mismatches. Off-target hits where the last 2 bases at the 3' end
 * are exact matches ("dangerous" hits) are penalized heavily.
 *
 * Returns 0–100 (100 = perfectly specific, 0 = non-specific).
 *
 * Excludes the specified exact site, or the first exact site if none is specified.
 */
export function specificityScore(
  primer: string,
  template: string,
  options?: SpecificityOptions,
): number {
  return assessPrimerSpecificity(primer, template, options).score;
}

interface PreparedSpecificityTemplate {
  readonly fwd: string;
  readonly rev: string;
  readonly tLen: number;
  readonly ambiguous: boolean;
}

/** Build a reusable specificity-scan template from an already-validated uppercase IUPAC string. */
function prepareSpecificityTemplateNormalized(t: string): PreparedSpecificityTemplate {
  let ambiguous = false;
  for (let i = 0; i < t.length; i++) {
    const c = t.charCodeAt(i);
    if (c !== 65 && c !== 67 && c !== 71 && c !== 84) {
      ambiguous = true;
      break;
    }
  }
  return {
    fwd: t,
    rev: reverseComplement(t),
    tLen: t.length,
    ambiguous,
  };
}

function assessPrimerSpecificityPrepared(
  p: string,
  prepared: PreparedSpecificityTemplate,
  options?: SpecificityOptions,
): PrimerSpecificity {
  const minMisEnd3 = options?.minMismatchesAtEnd3 ?? 2;
  if (!Number.isSafeInteger(minMisEnd3) || minMisEnd3 < 1 || minMisEnd3 > p.length) {
    throw new RangeError(
      `minMismatchesAtEnd3 must be a safe integer from 1 to the primer length (${p.length}).`,
    );
  }
  const pLen = p.length;
  const tLen = prepared.tLen;
  if (pLen > tLen) {
    return { score: 100, dangerousOffTargets: 0, intendedTargetFound: false };
  }

  const circular = options?.topology === "circular";
  const ambiguous = prepared.ambiguous;
  const prefixLength = pLen - minMisEnd3;
  const intended = options?.intendedSite;

  let intendedSkipped = false;
  let dangerousOffTargets = 0;

  // Fast charCode pre-check for the common 2-bp 3' terminus on canonical templates.
  const fastTwoBase = minMisEnd3 === 2 && !ambiguous;
  const term0 = p.charCodeAt(prefixLength);
  const term1 = minMisEnd3 >= 2 ? p.charCodeAt(prefixLength + 1) : 0;

  // Match the PCR simulator's 3'-anchored tailed-priming threshold so a primer
  // with an additional functional 3' annealing site never reports 100/100.
  const MIN_TAILED_ANNEALING = 15;
  const minDefiniteSupport = Math.max(
    minMisEnd3,
    Math.ceil(pLen * 0.5),
    pLen >= 15 ? Math.min(pLen - 3, 12) : 0,
  );
  const tailTmCache = new Map<number, number>();
  const acceptsTailedSuffix = (suffixLen: number): boolean => {
    if (suffixLen < MIN_TAILED_ANNEALING || suffixLen > pLen) return false;
    let tm = tailTmCache.get(suffixLen);
    if (tm === undefined) {
      tm = tmNearestNeighbor(p.slice(pLen - suffixLen));
      tailTmCache.set(suffixLen, tm);
    }
    return (suffixLen >= 18 && !(tm < 45)) || (suffixLen >= MIN_TAILED_ANNEALING && tm >= 55);
  };

  const hasTailedBinding = (strand: string, startIndex: number): boolean => {
    if (pLen < MIN_TAILED_ANNEALING) return false;
    let suffixLen = 0;
    let constrained = 0;
    let resolvedSuffixLen = 0;
    let resolvedActive = true;
    const minJ = Math.max(0, -startIndex);
    for (let j = pLen - 1; j >= minJ; j--) {
      const sc = strand.charCodeAt(startIndex + j);
      const pc = p.charCodeAt(j);
      if (sc === pc) {
        suffixLen++;
        constrained++;
        if (resolvedActive) resolvedSuffixLen++;
        continue;
      }
      if (!ambiguous) break;
      const sMask = sc < 128 ? PRIMER_IUPAC_MASK[sc] : 0;
      const pMask = pc < 128 ? PRIMER_IUPAC_MASK[pc] : 0;
      if ((sMask & pMask) === 0) break;
      suffixLen++;
      if (sMask !== 0b1111) {
        constrained++;
        if (resolvedActive) resolvedSuffixLen++;
      } else {
        resolvedActive = false;
      }
    }
    if (resolvedSuffixLen >= MIN_TAILED_ANNEALING && acceptsTailedSuffix(resolvedSuffixLen)) {
      return true;
    }
    return constrained >= MIN_TAILED_ANNEALING && acceptsTailedSuffix(suffixLen);
  };

  const scanSegment = (
    strand: string,
    startCount: number,
    coordOffset: number,
    direction: 1 | -1,
  ): void => {
    if (fastTwoBase) {
      for (let s = 0; s < startCount; s++) {
        const endPos = s + prefixLength;
        if (strand.charCodeAt(endPos) !== term0 || strand.charCodeAt(endPos + 1) !== term1) continue;
        let mm = 0;
        for (let j = 0; j < prefixLength; j++) {
          if (p.charCodeAt(j) !== strand.charCodeAt(s + j)) {
            if (++mm > 3) break;
          }
        }
        if (mm > 3) {
          if (hasTailedBinding(strand, s)) dangerousOffTargets++;
          continue;
        }
        if (mm === 0 && !intendedSkipped) {
          const i = coordOffset + s;
          if (!intended || (intended.strand === direction
            && intended.start === (direction === 1 ? i + 1 : (tLen - i - pLen + tLen) % tLen + 1))) {
            intendedSkipped = true;
            continue;
          }
        }
        dangerousOffTargets++;
      }
      return;
    }

    for (let s = 0; s < startCount; s++) {
      const endPos = s + prefixLength;
      let exactEnd = true;
      let constrainedEnd = 0;
      for (let k = 0; k < minMisEnd3; k++) {
        const sc = strand.charCodeAt(endPos + k);
        const pc = p.charCodeAt(prefixLength + k);
        if (sc === pc) {
          constrainedEnd++;
        } else {
          exactEnd = false;
        }
      }
      if (!exactEnd) {
        if (!ambiguous) continue;
        let mayPair = true;
        constrainedEnd = 0;
        for (let k = 0; k < minMisEnd3; k++) {
          const sc = strand.charCodeAt(endPos + k);
          const pc = p.charCodeAt(prefixLength + k);
          const sMask = sc < 128 ? PRIMER_IUPAC_MASK[sc] : 0;
          const pMask = pc < 128 ? PRIMER_IUPAC_MASK[pc] : 0;
          if ((sMask & pMask) === 0) {
            mayPair = false;
            break;
          }
          if (sMask !== 0b1111) constrainedEnd++;
        }
        if (!mayPair) continue;
      }
      let mm = 0;
      let exactPrefix = true;
      let constrainedPrefix = 0;
      for (let j = 0; j < prefixLength; j++) {
        const sc = strand.charCodeAt(s + j);
        const pc = p.charCodeAt(j);
        if (sc === pc) {
          constrainedPrefix++;
          continue;
        }
        exactPrefix = false;
        if (ambiguous) {
          const sMask = sc < 128 ? PRIMER_IUPAC_MASK[sc] : 0;
          const pMask = pc < 128 ? PRIMER_IUPAC_MASK[pc] : 0;
          if ((sMask & pMask) !== 0) {
            if (sMask !== 0b1111) constrainedPrefix++;
            continue;
          }
        }
        if (++mm > 3) break;
      }
      if (mm > 3) {
        if (hasTailedBinding(strand, s)) dangerousOffTargets++;
        continue;
      }
      // Require enough constrained (non-N) template bases so a long unknown
      // N gap is not misclassified as a binding site while partially resolved
      // duplicates are still caught as possible off-targets.
      if (constrainedEnd + constrainedPrefix < minDefiniteSupport) {
        if (hasTailedBinding(strand, s)) dangerousOffTargets++;
        continue;
      }
      if (mm === 0 && exactEnd && exactPrefix && !intendedSkipped) {
        const i = coordOffset + s;
        if (!intended || (intended.strand === direction
          && intended.start === (direction === 1 ? i + 1 : (tLen - i - pLen + tLen) % tLen + 1))) {
          intendedSkipped = true;
          continue;
        }
      }
      dangerousOffTargets++;
    }
  };

  const scanLinearOverhangTails = (strand: string): void => {
    if (circular || pLen <= MIN_TAILED_ANNEALING) return;
    const minStart = -(pLen - MIN_TAILED_ANNEALING);
    for (let s = minStart; s < 0; s++) {
      if (hasTailedBinding(strand, s)) dangerousOffTargets++;
    }
  };

  const linearCount = tLen - pLen + 1;
  const wrapCount = circular && pLen > 1 ? pLen - 1 : 0;
  const seamCoordStart = tLen - pLen + 1;

  // Forward strand (+1)
  scanLinearOverhangTails(prepared.fwd);
  scanSegment(prepared.fwd, linearCount, 0, 1);
  if (wrapCount > 0) {
    const seam = prepared.fwd.slice(seamCoordStart) + prepared.fwd.slice(0, pLen - 1);
    scanSegment(seam, wrapCount, seamCoordStart, 1);
  }

  // Reverse strand (-1)
  scanLinearOverhangTails(prepared.rev);
  scanSegment(prepared.rev, linearCount, 0, -1);
  if (wrapCount > 0) {
    const seam = prepared.rev.slice(seamCoordStart) + prepared.rev.slice(0, pLen - 1);
    scanSegment(seam, wrapCount, seamCoordStart, -1);
  }

  const score = Math.max(0, 100 - 10 * dangerousOffTargets);
  return { score, dangerousOffTargets, intendedTargetFound: intendedSkipped };
}

/**
 * Return the template-local evidence behind `specificityScore`.
 *
 * This deliberately does not claim genome-wide specificity. The specified exact
 * site, or the first exact hit when unspecified, is excluded; every additional
 * near-match with an exact 3' terminus is reported as a dangerous off-target,
 * as is one whose terminus meets compatible template ambiguity codes.
 */
export function assessPrimerSpecificity(
  primer: string,
  template: string,
  options?: SpecificityOptions,
): PrimerSpecificity {
  if (typeof primer !== "string" || typeof template !== "string") {
    throw new TypeError("Primer specificity requires primer and template strings.");
  }
  const p = primer.toUpperCase().replace(/\s+/g, "");
  const t = template.toUpperCase().replace(/\s+/g, "").replace(/U/g, "T");
  if (!p || !isUpperAcgtRange(p, 0, p.length)) {
    throw new Error("Primer specificity requires a non-empty A/C/G/T primer sequence.");
  }
  let ambiguous = false;
  for (let i = 0; i < t.length; i++) {
    const c = t.charCodeAt(i);
    const mask = c < 128 ? PRIMER_IUPAC_MASK[c] : 0;
    if (mask === 0) {
      throw new Error("Primer specificity template must contain only DNA IUPAC bases.");
    }
    if (c !== 65 && c !== 67 && c !== 71 && c !== 84) ambiguous = true;
  }
  const minMisEnd3 = options?.minMismatchesAtEnd3 ?? 2;
  if (!Number.isSafeInteger(minMisEnd3) || minMisEnd3 < 1 || minMisEnd3 > p.length) {
    throw new RangeError(
      `minMismatchesAtEnd3 must be a safe integer from 1 to the primer length (${p.length}).`,
    );
  }
  if (p.length > t.length) {
    return { score: 100, dangerousOffTargets: 0, intendedTargetFound: false };
  }
  const prepared: PreparedSpecificityTemplate = {
    fwd: t,
    rev: reverseComplement(t),
    tLen: t.length,
    ambiguous,
  };
  return assessPrimerSpecificityPrepared(p, prepared, options);
}

function withSpecificityWarning(
  quality: PrimerQuality,
  specificity: PrimerSpecificity,
): PrimerQuality {
  if (specificity.dangerousOffTargets === 0) return quality;
  const hitLabel = specificity.dangerousOffTargets === 1 ? "site" : "sites";
  return {
    ...quality,
    warnings: [
      ...quality.warnings,
      `${specificity.dangerousOffTargets} additional template-local primer-like ${hitLabel} ` +
        `(specificity ${specificity.score}/100; not a genome-wide search)`,
    ],
  };
}

function specificityAwareScore(candidate: PrimerCandidate): number {
  return candidate.quality.score - 2 * (100 - candidate.specificity.score);
}

interface RawSingleCandidate {
  readonly seq: string;
  readonly start: number;
  readonly end: number;
  readonly strand: 1 | -1;
  readonly cheap: CheapPrimerMetrics;
  readonly origIdx: number;
}

/**
 * Pick the best single primer after lazy thermodynamic folding and template-local
 * specificity assessment.
 *
 * `cheap.scoreUpperBound` is an exact upper bound on `quality.score`, and a
 * specificity penalty can only lower `quality.score`. Folding in descending
 * `scoreUpperBound` order and stopping once `scoreUpperBound < bestScore`
 * guarantees the exact same winner and tie-breaking as folding every candidate.
 */
function bestSpecificityAwareLazyCandidate(
  rawCandidates: RawSingleCandidate[],
  preparedTemplate: PreparedSpecificityTemplate,
  topology?: "linear" | "circular",
): PrimerCandidate | null {
  if (rawCandidates.length === 0) return null;
  const byUpper = [...rawCandidates].sort((a, b) =>
    b.cheap.scoreUpperBound - a.cheap.scoreUpperBound || a.origIdx - b.origIdx,
  );
  const qualityCache = new Map<string, PrimerQuality>();
  const specificityCache = new Map<string, PrimerSpecificity>();
  const unassessedSpecificity: PrimerSpecificity = {
    score: 100,
    dangerousOffTargets: 0,
    intendedTargetFound: false,
  };

  let bestFloor = Number.NEGATIVE_INFINITY;
  const folded: Array<{ candidate: PrimerCandidate; origIdx: number }> = [];

  for (let i = 0; i < byUpper.length; i++) {
    const raw = byUpper[i];
    if (raw.cheap.scoreUpperBound < bestFloor) break;
    let quality = qualityCache.get(raw.seq);
    if (!quality) {
      quality = completePrimerQuality(raw.cheap, raw.seq);
      qualityCache.set(raw.seq, quality);
    }
    const candidate: PrimerCandidate = {
      seq: raw.seq,
      start: raw.start,
      end: raw.end,
      strand: raw.strand,
      quality,
      specificity: unassessedSpecificity,
    };
    folded.push({ candidate, origIdx: raw.origIdx });
    if (quality.score >= bestFloor) {
      let specificity = specificityCache.get(raw.seq);
      if (!specificity) {
        specificity = assessPrimerSpecificityPrepared(raw.seq, preparedTemplate, { topology, intendedSite: candidate });
        specificityCache.set(raw.seq, specificity);
      }
      const composite = quality.score - 2 * (100 - specificity.score);
      if (composite > bestFloor) bestFloor = composite;
    }
  }

  folded.sort((a, b) => b.candidate.quality.score - a.candidate.quality.score || a.origIdx - b.origIdx);
  let best: PrimerCandidate | null = null;
  let bestScore = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < folded.length; i++) {
    const candidate = folded[i].candidate;
    if (candidate.quality.score < bestScore) break;
    let specificity = specificityCache.get(candidate.seq);
    if (!specificity) {
      specificity = assessPrimerSpecificityPrepared(candidate.seq, preparedTemplate, { topology, intendedSite: candidate });
      specificityCache.set(candidate.seq, specificity);
    }
    const assessed: PrimerCandidate = {
      ...candidate,
      specificity,
      quality: withSpecificityWarning(candidate.quality, specificity),
    };
    const compositeScore = specificityAwareScore(assessed);
    if (compositeScore > bestScore) {
      best = assessed;
      bestScore = compositeScore;
    }
  }
  return best;
}

// ────────────────────────────────────────────────────────────────────────────
// Primer pair design
// ────────────────────────────────────────────────────────────────────────────

/** Resolve PrimerPairOptions with defaults filled in. */
function resolvePairOpts(opts?: PrimerPairOptions) {
  return {
    minProductSize: opts?.minProductSize ?? 100,
    maxProductSize: opts?.maxProductSize ?? 3000,
    targetTm: opts?.targetTm ?? PRIMER_DESIGN_DEFAULTS.targetTm,
    tmTolerance: opts?.tmTolerance ?? PRIMER_DESIGN_DEFAULTS.tmTolerance,
    minLength: opts?.lengthRange?.[0] ?? PRIMER_DESIGN_DEFAULTS.minLength,
    maxLength: opts?.lengthRange?.[1] ?? PRIMER_DESIGN_DEFAULTS.maxLength,
    flankingWindow: opts?.flankingWindow ?? 40,
    maxCandidates: opts?.maxCandidates ?? 10,
  };
}

function validatePrimerDesignInput(
  template: string,
  targetStart: number,
  targetEnd: number,
  topology?: "linear" | "circular",
) {
  if (typeof template !== "string") {
    throw new TypeError("Primer-design template must be a DNA string.");
  }
  const normalized = template.toUpperCase();
  if (normalized.length === 0) {
    throw new RangeError("Primer-design template must not be empty.");
  }
  if (!/^[ACGTRYSWKMBDHVN]+$/.test(normalized)) {
    throw new RangeError("Primer-design template must contain only DNA IUPAC bases.");
  }
  if (!Number.isSafeInteger(targetStart) || !Number.isSafeInteger(targetEnd)) {
    throw new RangeError("Primer-design target coordinates must be finite safe integers.");
  }
  if (targetStart < 1 || targetEnd < 1 || targetStart > normalized.length || targetEnd > normalized.length
    || (topology !== "circular" && targetEnd < targetStart)) {
    throw new RangeError(
      `Primer-design target must be an inclusive range within 1..${normalized.length}.`,
    );
  }
  if (topology !== "circular") return [normalized, targetStart, targetEnd, 0] as const;
  // Place the target in the middle of its complementary arc, so either end
  // can use flanking sequence across the stored origin. Scan specificity on
  // this whole, singly rotated molecule; map returned sites back afterward.
  const length = normalized.length;
  const span = (targetEnd - targetStart + length) % length + 1;
  const upstream = Math.floor((length - span) / 2);
  const offset = (targetStart - 1 - upstream + length) % length;
  return [normalized.slice(offset) + normalized.slice(0, offset),
    upstream + 1, upstream + span, offset] as const;
}

function validatePrimerDesignOptions(
  values: {
    targetTm: number;
    tmTolerance: number;
    minLength: number;
    maxLength: number;
    flankingWindow: number;
    maxCandidates?: number;
    minProductSize?: number;
    maxProductSize?: number;
  },
): void {
  const {
    targetTm,
    tmTolerance,
    minLength,
    maxLength,
    flankingWindow,
    maxCandidates,
    minProductSize,
    maxProductSize,
  } = values;

  if (!Number.isFinite(targetTm)) {
    throw new RangeError("Primer targetTm must be finite.");
  }
  if (!Number.isFinite(tmTolerance) || tmTolerance < 0) {
    throw new RangeError("Primer tmTolerance must be finite and non-negative.");
  }
  if (
    !Number.isSafeInteger(minLength)
    || !Number.isSafeInteger(maxLength)
    || minLength < 2
    || maxLength < minLength
  ) {
    throw new RangeError(
      "Primer lengthRange must contain ordered finite safe integers of at least 2 bases.",
    );
  }
  if (!Number.isSafeInteger(flankingWindow) || flankingWindow < 0) {
    throw new RangeError("Primer flankingWindow must be a non-negative finite safe integer.");
  }
  if (maxCandidates !== undefined && (!Number.isSafeInteger(maxCandidates) || maxCandidates < 1)) {
    throw new RangeError("Primer maxCandidates must be a positive finite safe integer.");
  }
  if (
    minProductSize !== undefined
    && maxProductSize !== undefined
    && (
      !Number.isSafeInteger(minProductSize)
      || !Number.isSafeInteger(maxProductSize)
      || minProductSize < 1
      || maxProductSize < minProductSize
    )
  ) {
    throw new RangeError(
      "Primer product-size bounds must be ordered positive finite safe integers.",
    );
  }
}

/**
 * Generate ranked PCR primer pairs for a target region on a template.
 *
 * @param template     DNA sequence, 5'→3', uppercase or lowercase.
 * @param targetStart  1-based inclusive start of the amplification target.
 * @param targetEnd    1-based inclusive end of the amplification target.
 * @param options      Tuning parameters.
 * @returns Compliant pairs first; alternatives by warning count, then overall score (highest first).
 */
export function designPrimerPairs(
  template: string,
  targetStart: number,
  targetEnd: number,
  options?: PrimerPairOptions,
): PrimerPair[] {
  const [T, start, end, offset] = validatePrimerDesignInput(template, targetStart, targetEnd, options?.topology);
  targetStart = start;
  targetEnd = end;
  const tLen = T.length;

  const {
    minProductSize,
    maxProductSize,
    targetTm,
    tmTolerance,
    minLength,
    maxLength,
    flankingWindow,
    maxCandidates,
  } = resolvePairOpts(options);

  validatePrimerDesignOptions({
    minProductSize,
    maxProductSize,
    targetTm,
    tmTolerance,
    minLength,
    maxLength,
    flankingWindow,
    maxCandidates,
  });

  const searchWindows = [flankingWindow];
  if (flankingWindow > 0) {
    const maxAdaptiveWindow = Math.min(tLen, 160, flankingWindow * 3);
    while (searchWindows[searchWindows.length - 1] < maxAdaptiveWindow) {
      searchWindows.push(Math.min(maxAdaptiveWindow, searchWindows[searchWindows.length - 1] * 2));
    }
  }

  const scoreOpts: PrimerScoreOptions = {
    targetTm,
    targetTmTolerance: tmTolerance,
    minLength,
    maxLength,
  };
  const minGcConstraint = options?.minGc ?? 0;
  const maxGcConstraint = options?.maxGc ?? 1;
  const minGcClampConstraint = options?.minGcClamp ?? 0;
  const maxTmDiff = options?.maxTmDifference ?? tmTolerance;
  const forwardTailUpper = (options?.forwardTail ?? "").toUpperCase();
  const reverseTailUpper = (options?.reverseTail ?? "").toUpperCase();
  const preparedTemplate = prepareSpecificityTemplateNormalized(T);

  // Memoize cheap metrics, thermodynamic folding, specificity, and cross-dimer
  // calculations across adaptive widening windows so no oligo is folded twice.
  const cheapCache = new Map<string, CheapPrimerMetrics>();
  const fwdQualityCache = new Map<string, PrimerQuality>();
  const revQualityCache = new Map<string, PrimerQuality>();
  const specificityCache = new Map<string, PrimerSpecificity>();
  const crossDimerCache = new Map<string, PrimerStructure>();
  const getCheap = (seq: string): CheapPrimerMetrics => {
    let entry = cheapCache.get(seq);
    if (!entry) {
      entry = computeCheapPrimerMetrics(seq, scoreOpts);
      cheapCache.set(seq, entry);
    }
    return entry;
  };
  const getFwdQuality = (seq: string, cheap: CheapPrimerMetrics): PrimerQuality => {
    let quality = fwdQualityCache.get(seq);
    if (!quality) {
      quality = completePrimerQuality(cheap, forwardTailUpper + seq);
      fwdQualityCache.set(seq, quality);
    }
    return quality;
  };
  const getRevQuality = (seq: string, cheap: CheapPrimerMetrics): PrimerQuality => {
    let quality = revQualityCache.get(seq);
    if (!quality) {
      quality = completePrimerQuality(cheap, reverseTailUpper + seq);
      revQualityCache.set(seq, quality);
    }
    return quality;
  };
  const getCrossDimer = (fwdSeq: string, revSeq: string): PrimerStructure => {
    const key = `${fwdSeq}|${revSeq}`;
    let res = crossDimerCache.get(key);
    if (!res) {
      res = crossDimerThermodynamics(forwardTailUpper + fwdSeq, reverseTailUpper + revSeq);
      crossDimerCache.set(key, res);
    }
    return res;
  };

  let closestPairs: PrimerPair[] = [];
  let inToleranceFallback: PrimerPair[] = [];
  for (let index = 0; index < searchWindows.length; index++) {
    const pairs = designAtWindow(searchWindows[index], index === searchWindows.length - 1);
    if (!pairs) continue;
    const inTolerance = pairs.filter((pair) =>
      Math.abs(pair.forward.quality.tm - targetTm) <= tmTolerance
      && Math.abs(pair.reverse.quality.tm - targetTm) <= tmTolerance,
    );
    if (inTolerance.some(pair => pair.forward.quality.withinLimits && pair.reverse.quality.withinLimits
      && pair.structureWithinLimits)) return remapPairs(inTolerance.slice(0, maxCandidates));
    // Preserve the first usable numeric shortlist while looking farther for
    // structurally cleared alternatives. A risky first window is not proof
    // that the entire adaptive search has no clean pair.
    if (inTolerance.length > 0 && inToleranceFallback.length === 0) inToleranceFallback = inTolerance;
    closestPairs = pairs;
  }
  const fallback = (inToleranceFallback.length ? inToleranceFallback : closestPairs).slice(0, maxCandidates);
  for (const pair of fallback) {
    if (!pair.structureWithinLimits) pair.warnings.push(NO_CLEAN_PRIMER_PAIR_WARNING);
  }
  return remapPairs(fallback);

  function remapPairs(pairs: PrimerPair[]): PrimerPair[] {
    for (const pair of pairs) {
      remapCircularPrimer(pair.forward, offset, tLen);
      remapCircularPrimer(pair.reverse, offset, tLen);
    }
    return pairs;
  }

  function designAtWindow(searchWindow: number, includeClosest: boolean): PrimerPair[] | null {
    const assessSpecificity = (candidate: PrimerCandidate): PrimerSpecificity => {
      const cached = specificityCache.get(candidate.seq);
      if (cached) return cached;
      const assessed = assessPrimerSpecificityPrepared(candidate.seq, preparedTemplate, {
        topology: options?.topology,
        intendedSite: candidate,
      });
      specificityCache.set(candidate.seq, assessed);
      return assessed;
    };
    const unassessedSpecificity: PrimerSpecificity = {
      score: 100,
      dangerousOffTargets: 0,
      intendedTargetFound: false,
    };
    const assessCandidate = (candidate: PrimerCandidate): PrimerCandidate => {
      const specificity = assessSpecificity(candidate);
      return {
        ...candidate,
        specificity,
        quality: withSpecificityWarning(candidate.quality, specificity),
      };
    };

    type RawArm = {
      seq: string;
      start: number;
      end: number;
      strand: 1 | -1;
      cheap: CheapPrimerMetrics;
      inTolerance: boolean;
      candidate: PrimerCandidate | null;
    };

    // ── Collect forward primer candidates (cheap filter before folding) ────
    const fwdRaw: RawArm[] = [];
    for (let len = minLength; len <= maxLength; len++) {
      const windowBegin = Math.max(1, targetStart - searchWindow);
      const windowEnd = targetStart;
      for (let primerStart1 = windowBegin; primerStart1 + len - 1 <= windowEnd - 1; primerStart1++) {
        const primerEnd1 = primerStart1 + len - 1;
        if (primerEnd1 > tLen) break;
        if (!isUpperAcgtRange(T, primerStart1 - 1, primerEnd1)) continue;
        const seq = T.slice(primerStart1 - 1, primerEnd1);
        const cheap = getCheap(seq);
        if (cheap.gc < minGcConstraint || cheap.gc > maxGcConstraint || cheap.gcClamp < minGcClampConstraint) continue;
        fwdRaw.push({
          seq,
          start: primerStart1,
          end: primerEnd1,
          strand: 1,
          cheap,
          inTolerance: Math.abs(cheap.tm - targetTm) <= tmTolerance,
          candidate: null,
        });
      }
    }

    // ── Collect reverse primer candidates (cheap filter before folding) ────
    const revRaw: RawArm[] = [];
    for (let len = minLength; len <= maxLength; len++) {
      const windowBegin = targetEnd + 1;
      const windowEnd = Math.min(tLen, targetEnd + searchWindow);
      for (let primerStart1 = windowBegin; primerStart1 + len - 1 <= windowEnd; primerStart1++) {
        const primerEnd1 = primerStart1 + len - 1;
        if (primerEnd1 > tLen) break;
        if (!isUpperAcgtRange(T, primerStart1 - 1, primerEnd1)) continue;
        const seq = reverseComplement(T.slice(primerStart1 - 1, primerEnd1));
        const cheap = getCheap(seq);
        if (cheap.gc < minGcConstraint || cheap.gc > maxGcConstraint || cheap.gcClamp < minGcClampConstraint) continue;
        revRaw.push({
          seq,
          start: primerStart1,
          end: primerEnd1,
          strand: -1,
          cheap,
          inTolerance: Math.abs(cheap.tm - targetTm) <= tmTolerance,
          candidate: null,
        });
      }
    }

    // Pair on product size and Tm difference before folding individual oligos.
    const rawPairs: Array<{ fwd: RawArm; rev: RawArm; productSize: number; inTolerance: boolean }> = [];
    let hasInTolerancePair = false;
    for (let fi = 0; fi < fwdRaw.length; fi++) {
      const fwd = fwdRaw[fi];
      const fwdTm = fwd.cheap.tm;
      const fwdStart = fwd.start;
      for (let ri = 0; ri < revRaw.length; ri++) {
        const rev = revRaw[ri];
        const productSize = rev.end - fwdStart + 1;
        if (productSize < minProductSize || productSize > maxProductSize) continue;
        if (Math.abs(fwdTm - rev.cheap.tm) > maxTmDiff) continue;
        const pairInTol = fwd.inTolerance && rev.inTolerance;
        if (pairInTol) hasInTolerancePair = true;
        rawPairs.push({ fwd, rev, productSize, inTolerance: pairInTol });
      }
    }

    if (!hasInTolerancePair && !includeClosest) return null;

    // When any in-tolerance pair exists, out-of-tolerance pairs are strictly
    // dominated and excluded by the caller's in-tolerance filter; fold only
    // oligos belonging to pairs that can participate in the returned ranking.
    const activeRawPairs = hasInTolerancePair
      ? rawPairs.filter((p) => p.inTolerance)
      : rawPairs;

    const candidatePairs: Array<{ forward: PrimerCandidate; reverse: PrimerCandidate; productSize: number }> = new Array(activeRawPairs.length);
    for (let i = 0; i < activeRawPairs.length; i++) {
      const rp = activeRawPairs[i];
      if (!rp.fwd.candidate) {
        rp.fwd.candidate = {
          seq: rp.fwd.seq,
          start: rp.fwd.start,
          end: rp.fwd.end,
          strand: 1,
          quality: getFwdQuality(rp.fwd.seq, rp.fwd.cheap),
          specificity: unassessedSpecificity,
        };
      }
      if (!rp.rev.candidate) {
        rp.rev.candidate = {
          seq: rp.rev.seq,
          start: rp.rev.start,
          end: rp.rev.end,
          strand: -1,
          quality: getRevQuality(rp.rev.seq, rp.rev.cheap),
          specificity: unassessedSpecificity,
        };
      }
      candidatePairs[i] = {
        forward: rp.fwd.candidate,
        reverse: rp.rev.candidate,
        productSize: rp.productSize,
      };
    }

    const pairIsInTolerance = (pair: { forward: PrimerCandidate; reverse: PrimerCandidate }): boolean =>
      Math.abs(pair.forward.quality.tm - targetTm) <= tmTolerance
      && Math.abs(pair.reverse.quality.tm - targetTm) <= tmTolerance;
    const pairMeetsLimits = (pair: { forward: PrimerCandidate; reverse: PrimerCandidate; crossDimerTm?: number }): boolean =>
      pair.forward.quality.withinLimits === true && pair.reverse.quality.withinLimits === true
      && (pair.crossDimerTm ?? 0) <= PRIMER_STRUCTURE_TM_LIMIT;
    const pairTmDistance = (pair: { forward: PrimerCandidate; reverse: PrimerCandidate }): number =>
      Math.abs(pair.forward.quality.tm - targetTm) + Math.abs(pair.reverse.quality.tm - targetTm);

    candidatePairs.sort((a, b) => {
      if (pairMeetsLimits(a) !== pairMeetsLimits(b)) return pairMeetsLimits(a) ? -1 : 1;
      const aInRange = pairIsInTolerance(a);
      const bInRange = pairIsInTolerance(b);
      if (aInRange !== bInRange) return aInRange ? -1 : 1;
      const quality = (b.forward.quality.score + b.reverse.quality.score)
        - (a.forward.quality.score + a.reverse.quality.score);
      if (quality !== 0) return quality;
      const distance = pairTmDistance(a) - pairTmDistance(b);
      if (distance !== 0) return distance;
      return (b.forward.seq.length + b.reverse.seq.length) - (a.forward.seq.length + a.reverse.seq.length);
    });

    // Specificity scans are O(candidate count × template length). Assess each
    // distinct oligo in a bounded pool of the best complete pairs, preserving
    // every Tm-feasible pair that can reach the returned top-N list.
    const candidatePoolLimit = Math.max(40, maxCandidates * 8);
    const candidatePairPool: typeof candidatePairs = [];
    // Keep forward diversity within each compliance group, but exhaust the
    // compliant alternatives (including repeated forward arms) before taking
    // any pair outside the limits.
    for (const compliant of [true, false]) {
      const group = candidatePairs.filter((pair) => pairMeetsLimits(pair) === compliant);
      const pooledForwardSequences = new Set<string>();
      const pooledPairs = new Set<typeof candidatePairs[number]>();
      for (const pair of group) {
        if (candidatePairPool.length >= candidatePoolLimit) break;
        if (pooledForwardSequences.has(pair.forward.seq)) continue;
        candidatePairPool.push(pair);
        pooledPairs.add(pair);
        pooledForwardSequences.add(pair.forward.seq);
      }
      for (const pair of group) {
        if (candidatePairPool.length >= candidatePoolLimit) break;
        if (pooledPairs.has(pair)) continue;
        candidatePairPool.push(pair);
      }
      if (candidatePairPool.length >= candidatePoolLimit) break;
    }

    // ── Score the shortlisted complete pairs ───────────────────────────────
    const pairs: PrimerPair[] = [];

    const assessPair = (candidatePair: typeof candidatePairs[number]): void => {
      const fwd = assessCandidate(candidatePair.forward);
      const rev = assessCandidate(candidatePair.reverse);
      const productSize = candidatePair.productSize;
      const tmDiff = Math.abs(fwd.quality.tm - rev.quality.tm);

      const crossDimer = getCrossDimer(fwd.seq, rev.seq);
      const crossDimerDG = crossDimer.dg, crossDimerTm = crossDimer.tm;
      const structureWithinLimits = [fwd.quality.hairpinTm!, fwd.quality.selfDimerTm!,
        rev.quality.hairpinTm!, rev.quality.selfDimerTm!, crossDimerTm].every(tm => tm <= PRIMER_STRUCTURE_TM_LIMIT);
      // Existing result cards derive compliance from the two arm flags. Keep
      // a pair-only failure visible there, without mutating shared candidates.
      if (crossDimerTm > PRIMER_STRUCTURE_TM_LIMIT) {
        fwd.quality = { ...fwd.quality, withinLimits: false };
        rev.quality = { ...rev.quality, withinLimits: false };
      }
      const pairSpecificity = Math.min(fwd.specificity.score, rev.specificity.score);
      let overallScore = (fwd.quality.score + rev.quality.score) / 2 - 5 * tmDiff;
      // A missing 3′ GC clamp affects either PCR arm, so retain its full
      // penalty at pair level instead of halving it in the mean quality.
      overallScore -= 2.5 * Number(fwd.quality.gcClamp === 0)
        + 2.5 * Number(rev.quality.gcClamp === 0);
      // A single additional template-local priming site can create a competing
      // amplicon, so specificity is a first-class ranking factor rather than
      // a decorative metric. Each 10-point specificity loss costs 20 ranking
      // points, enough to move an otherwise green pair below a truly unique
      // alternative.
      overallScore -= 2 * (100 - pairSpecificity);
      if (crossDimerDG < -6) {
        overallScore -= 10;
      }
      overallScore = Math.max(0, overallScore);

      const warnings: string[] = [];
      if (pairSpecificity < 100) {
        warnings.push(
          `${PAIR_SPECIFICITY_WARNING_PREFIX}${pairSpecificity}/100 ` +
            `(forward ${fwd.specificity.score}, reverse ${rev.specificity.score}); ` +
            "review competing amplicons and run a genome-wide search when applicable.",
        );
      }
      if (crossDimerDG < -6) {
        warnings.push(`Strong cross-dimer (ΔG = ${crossDimerDG.toFixed(1)} kcal/mol).`);
      }
      if (crossDimerTm > PRIMER_STRUCTURE_TM_LIMIT) {
        warnings.push(`Cross-dimer Tm ${crossDimerTm.toFixed(1)} °C exceeds the ${PRIMER_STRUCTURE_TM_LIMIT} °C limit.`);
      }

      pairs.push({
        forward: fwd,
        reverse: rev,
        productSize,
        tmDifference: tmDiff,
        overallScore,
        crossDimerDG,
        crossDimerTm,
        structureWithinLimits,
        specificityScore: pairSpecificity,
        warnings,
      });
    };
    for (const candidatePair of candidatePairPool) assessPair(candidatePair);
    // A pool filled by complementary partners must not hide an unscreened
    // clean pair. Only expand it when necessary; unchanged clean shortlists
    // keep their existing scores, specificity work and order.
    const cleanCount = () => pairs.filter(pair => pairMeetsLimits(pair) && pairIsInTolerance(pair)).length;
    if (cleanCount() === 0) {
      const assessed = new Set(candidatePairPool);
      for (const candidatePair of candidatePairs) {
        if (assessed.has(candidatePair) || !pairMeetsLimits(candidatePair) || !pairIsInTolerance(candidatePair)) continue;
        assessPair(candidatePair);
        if (cleanCount() >= maxCandidates) break;
      }
    }

    // Preserve compliant ranking; outside the limits, prefer fewer warnings
    // (including fold risks), then overall score, even when forward oligos repeat.
    pairs.sort((a, b) => {
      if (pairMeetsLimits(a) !== pairMeetsLimits(b)) return pairMeetsLimits(a) ? -1 : 1;
      if (!pairMeetsLimits(a)) {
        const missed = primerPairRowWarnings(a).length - primerPairRowWarnings(b).length;
        if (missed !== 0) return missed;
        if (a.overallScore !== b.overallScore) return b.overallScore - a.overallScore;
      }
      const aInRange = pairIsInTolerance(a);
      const bInRange = pairIsInTolerance(b);
      if (aInRange !== bInRange) return aInRange ? -1 : 1;
      if (a.overallScore !== b.overallScore) return b.overallScore - a.overallScore;
      const distance = pairTmDistance(a) - pairTmDistance(b);
      if (distance !== 0) return distance;
      return (b.forward.seq.length + b.reverse.seq.length) - (a.forward.seq.length + a.reverse.seq.length);
    });
    return pairs;
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Single-primer design (Sanger sequencing mode)
// ────────────────────────────────────────────────────────────────────────────

export interface SinglePrimerOptions extends PrimerDesignConstraints {
  topology?: "linear" | "circular";
  targetTm?: number;
  tmTolerance?: number;
  lengthRange?: [number, number];
  /** Bases upstream/downstream of the target to search. Default 80. */
  flankingWindow?: number;
}

export interface SinglePrimerResult {
  /** Best-scoring forward primer (binds upstream of the target). */
  forward: PrimerCandidate;
  /** Best-scoring reverse primer (binds downstream of the target). */
  reverse: PrimerCandidate;
}

/**
 * Design a single high-quality forward primer AND a single high-quality
 * reverse primer for Sanger sequencing.
 *
 * Unlike designPrimerPairs, there is NO amplicon-size constraint and NO
 * cross-dimer check between the two primers. Each is scored independently
 * on Tm, GC%, GC clamp, self-dimer, and hairpin criteria.
 *
 * @param template     DNA sequence, 5'→3', uppercase or lowercase.
 * @param targetStart  1-based inclusive start of the region to sequence.
 * @param targetEnd    1-based inclusive end of the region to sequence.
 * @param options      Tuning parameters.
 * @returns The best forward and reverse primer, or null for each direction
 *          if no candidates are found.
 */
export function designSinglePrimers(
  template: string,
  targetStart: number,
  targetEnd: number,
  options?: SinglePrimerOptions,
): { forward: PrimerCandidate | null; reverse: PrimerCandidate | null } {
  const [T, start, end, offset] = validatePrimerDesignInput(template, targetStart, targetEnd, options?.topology);
  targetStart = start;
  targetEnd = end;
  const tLen = T.length;

  const targetTm = options?.targetTm ?? PRIMER_DESIGN_DEFAULTS.targetTm;
  const tmTolerance = options?.tmTolerance ?? PRIMER_DESIGN_DEFAULTS.tmTolerance;
  const [minLength, maxLength] = options?.lengthRange ?? [PRIMER_DESIGN_DEFAULTS.minLength, PRIMER_DESIGN_DEFAULTS.maxLength];
  const flankingWindow = options?.flankingWindow ?? 80;

  validatePrimerDesignOptions({
    targetTm,
    tmTolerance,
    minLength,
    maxLength,
    flankingWindow,
  });

  const scoreOpts: PrimerScoreOptions = {
    targetTm,
    targetTmTolerance: tmTolerance,
    minLength,
    maxLength,
  };
  const minGcConstraint = options?.minGc ?? 0;
  const maxGcConstraint = options?.maxGc ?? 1;
  const minGcClampConstraint = options?.minGcClamp ?? 0;
  const preparedTemplate = prepareSpecificityTemplateNormalized(T);

  // ── Forward candidates (cheap pre-filter before lazy thermodynamic folding)
  const fwdRaw: RawSingleCandidate[] = [];
  for (let len = minLength; len <= maxLength; len++) {
    const windowBegin = Math.max(1, targetStart - flankingWindow);
    const windowEnd = targetStart;
    for (
      let primerStart1 = windowBegin;
      primerStart1 + len - 1 <= windowEnd - 1;
      primerStart1++
    ) {
      const primerEnd1 = primerStart1 + len - 1;
      if (primerEnd1 > tLen) break;
      if (!isUpperAcgtRange(T, primerStart1 - 1, primerEnd1)) continue;
      const seq = T.slice(primerStart1 - 1, primerEnd1);
      const cheap = computeCheapPrimerMetrics(seq, scoreOpts);
      if (cheap.gc < minGcConstraint || cheap.gc > maxGcConstraint || cheap.gcClamp < minGcClampConstraint) continue;
      fwdRaw.push({
        seq,
        start: primerStart1,
        end: primerEnd1,
        strand: 1,
        cheap,
        origIdx: fwdRaw.length,
      });
    }
  }

  // ── Reverse candidates (cheap pre-filter before lazy thermodynamic folding)
  const revRaw: RawSingleCandidate[] = [];
  for (let len = minLength; len <= maxLength; len++) {
    const windowBegin = targetEnd + 1;
    const windowEnd = Math.min(tLen, targetEnd + flankingWindow);
    for (
      let primerEnd1 = windowBegin + len - 1;
      primerEnd1 <= windowEnd + len - 1;
      primerEnd1++
    ) {
      const primerStart1 = primerEnd1 - len + 1;
      if (primerStart1 < 1 || primerEnd1 > tLen) break;
      if (!isUpperAcgtRange(T, primerStart1 - 1, primerEnd1)) continue;
      const seq = reverseComplement(T.slice(primerStart1 - 1, primerEnd1));
      const cheap = computeCheapPrimerMetrics(seq, scoreOpts);
      if (cheap.gc < minGcConstraint || cheap.gc > maxGcConstraint || cheap.gcClamp < minGcClampConstraint) continue;
      revRaw.push({
        seq,
        start: primerStart1,
        end: primerEnd1,
        strand: -1,
        cheap,
        origIdx: revRaw.length,
      });
    }
  }

  const bestFwd = bestSpecificityAwareLazyCandidate(fwdRaw, preparedTemplate, options?.topology);
  const bestRev = bestSpecificityAwareLazyCandidate(revRaw, preparedTemplate, options?.topology);

  if (bestFwd) remapCircularPrimer(bestFwd, offset, tLen);
  if (bestRev) remapCircularPrimer(bestRev, offset, tLen);
  return { forward: bestFwd, reverse: bestRev };
}

function remapCircularPrimer(primer: PrimerCandidate, offset: number, length: number): void {
  primer.start = (primer.start - 1 + offset) % length + 1;
  primer.end = (primer.end - 1 + offset) % length + 1;
}

// ────────────────────────────────────────────────────────────────────────────
// Convenience wrapper
// ────────────────────────────────────────────────────────────────────────────

/**
 * Design PCR primers for a specific feature on a plasmid.
 *
 * @param plasmid       The plasmid (must have `.sequence`).
 * @param featureIndex  0-based index into `plasmid.features`.
 * @param options       Primer design options.
 * @returns Ranked primer pairs, or empty array if no sequence is available.
 */
export function designPrimersForFeature(
  plasmid: Plasmid,
  featureIndex: number,
  options?: PrimerPairOptions,
): PrimerPair[] {
  if (!plasmid.sequence) return [];

  const feature = plasmid.features[featureIndex];
  if (!feature) return [];

  return designPrimerPairs(
    plasmid.sequence,
    feature.start,
    feature.end,
    { ...options, topology: plasmid.topology },
  );
}
