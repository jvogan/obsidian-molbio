/**
 * tm-utils.ts — Shared Tm helpers for pcr.ts / primer.ts / sdm.ts.
 *
 * Pure module; zero Obsidian imports. Safe for test bundling.
 *
 * The point of `safeTm` is to centralize the "compute Tm, but never throw"
 * pattern that was previously duplicated across pcr.ts, primer.ts (scorePrimer),
 * and sdm.ts. Each caller previously caught throws from `tmNearestNeighbor` and
 * silently filled NaN, which lost diagnostic context. `safeTm` returns both the
 * numeric value (NaN on failure) AND an optional `reason` string callers can
 * surface as a warning.
 */
import { tmNearestNeighbor, type TmOptions } from "./primer";

export interface SafeTmResult {
  /** Tm in °C, or NaN if the calculation could not run. */
  tm: number;
  /** Human-readable reason the Tm is NaN. Absent on success. */
  reason?: string;
}

/**
 * Compute Tm without throwing. Formatting whitespace and position digits are
 * ignored, but biological ambiguity is never deleted: removing an N/R/Y/etc.
 * would stitch its neighboring bases together and report a Tm for a sequence
 * that does not exist. Ambiguous or otherwise unsupported bases therefore
 * return NaN with an explicit reason.
 *
 * @param seq      Primer sequence (5'→3'). Case-insensitive. The nearest-
 *                 neighbor model requires an unambiguous A/C/G/T sequence.
 * @param options  Optional Tm options forwarded to `tmNearestNeighbor`.
 */
export function safeTm(seq: string, options?: TmOptions): SafeTmResult {
  const clean = (seq ?? "").toUpperCase().replace(/[\s\d]/g, "");
  if (clean.length === 0) {
    return {
      tm: NaN,
      reason: "Tm not computed: sequence had no canonical ACGT bases",
    };
  }

  const unsupported = [...new Set([...clean].filter((base) => !/[ACGT]/.test(base)))].sort();
  if (unsupported.length > 0) {
    const ambiguityCodes = unsupported.filter((base) => /[NRYSWKMBDHV]/.test(base));
    const invalidCharacters = unsupported.filter((base) => !/[NRYSWKMBDHV]/.test(base));
    const details = [
      ambiguityCodes.length > 0
        ? `IUPAC ambiguity code${ambiguityCodes.length === 1 ? "" : "s"} ${ambiguityCodes.join(", ")}`
        : "",
      invalidCharacters.length > 0
        ? `unsupported character${invalidCharacters.length === 1 ? "" : "s"} ${invalidCharacters.join(", ")}`
        : "",
    ].filter(Boolean).join("; ");
    return {
      tm: NaN,
      reason:
        `Tm not computed: nearest-neighbor calculation requires an unambiguous A/C/G/T sequence; found ${details}. ` +
        "Non-ACGT symbols were not removed.",
    };
  }

  if (clean.length < 2) {
    return {
      tm: NaN,
      reason: "Tm not computed: sequence too short (< 2 ACGT bases)",
    };
  }
  try {
    return { tm: tmNearestNeighbor(clean, options) };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { tm: NaN, reason: `Tm not computed: ${msg}` };
  }
}
