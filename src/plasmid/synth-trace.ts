// ─────────────────────────────────────────────────────────────────────────────
// synth-trace.ts — synthesize an idealized chromatogram from base calls.
//
// Reads that have no measured .ab1 trace (inline / FASTA reads) otherwise show
// "no chromatogram data". This produces one evenly-spaced Gaussian peak per
// base in the matching A/C/G/T channel, shaped to match the Ab1ParseResult the
// existing aligned-chromatogram layout/renderer already consume. Because the
// peaks are strictly increasing and evenly spaced, the aligned layout renders
// each peak centered under its base cell.
//
// The result is flagged `synthesized: true` so the UI never presents it as
// measured fluorescence (honesty — see the trace toggle + overlay badge).
// ─────────────────────────────────────────────────────────────────────────────

import type { Ab1ParseResult } from "./ab1";

/** Samples between adjacent base peaks. One alignment column = one base; the
 *  absolute sample scale is irrelevant to the aligned layout (it interpolates
 *  sample→X between anchors), only the even, monotonic spacing matters. */
const SAMPLES_PER_BASE = 12;
/** Gaussian half-width in samples (~1/3 of the base spacing → distinct peaks). */
const SIGMA = SAMPLES_PER_BASE / 3;
/** Peak amplitude — Int16 range, matches the scale of real decoded traces. */
const AMP = 1000;
/** Neutral Phred value for the inline/FASTA quality sentinel (-1) so synthesized
 *  base letters render crisp instead of low-quality faded. */
const NEUTRAL_Q = 40;

const CHANNEL_BASES = ["A", "C", "G", "T"] as const;

/** IUPAC degenerate code → the concrete bases it represents (ambiguous peaks
 *  split their amplitude across the matching channels). */
const IUPAC: Record<string, readonly string[]> = {
  R: ["A", "G"], Y: ["C", "T"], S: ["G", "C"], W: ["A", "T"],
  K: ["G", "T"], M: ["A", "C"], B: ["C", "G", "T"], D: ["A", "G", "T"],
  H: ["A", "C", "T"], V: ["A", "C", "G"], N: ["A", "C", "G", "T"],
};

export function synthesizeTrace(sequence: string, quality: number[]): Ab1ParseResult {
  const seq = (sequence ?? "").toUpperCase();
  const n = seq.length;
  // +1 so the render window (firstSample-pad .. lastSample+pad, clamped to
  // traceLength) is never truncated and the final peak's skirt is included.
  const traceLength = (n + 1) * SAMPLES_PER_BASE;

  const channels = new Map<string, { base: string; values: number[] }>();
  for (const b of CHANNEL_BASES) {
    channels.set(b, { base: b, values: new Array<number>(traceLength).fill(0) });
  }

  const baseCalls: { base: string; peakPosition: number; quality: number }[] = [];
  const halfWindow = Math.ceil(SIGMA * 3); // ±3σ covers the Gaussian

  for (let i = 0; i < n; i++) {
    const base = seq[i];
    const peak = (i + 1) * SAMPLES_PER_BASE;
    const q = quality?.[i];
    baseCalls.push({
      base,
      peakPosition: peak,
      quality: q != null && q >= 0 ? q : NEUTRAL_Q,
    });

    const targets = (CHANNEL_BASES as readonly string[]).includes(base)
      ? [base]
      : IUPAC[base] ?? [];
    if (targets.length === 0) continue; // gap / unknown → flat baseline
    const amp = AMP / targets.length;
    const lo = Math.max(0, peak - halfWindow);
    const hi = Math.min(traceLength - 1, peak + halfWindow);
    for (const t of targets) {
      const ch = channels.get(t);
      if (!ch) continue;
      for (let s = lo; s <= hi; s++) {
        const d = s - peak;
        ch.values[s] += amp * Math.exp(-(d * d) / (2 * SIGMA * SIGMA));
      }
    }
  }

  return {
    ok: true,
    sampleName: "synthesized",
    channels,
    baseCalls,
    traceLength,
    errors: [],
    warnings: ["Synthesized trace (idealized peaks from base calls — not measured .ab1 data)"],
    synthesized: true,
  };
}
