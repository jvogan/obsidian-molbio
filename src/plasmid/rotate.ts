import { MULTIPART_TRANSFORM_REFUSAL } from "./multipart-guard";
/**
 * rotate.ts — Pure function to renumber a circular plasmid.
 *
 * `rotateOrigin(plasmid, newOrigin)` returns a new Plasmid whose sequence
 * begins at the given 1-based position on the original, with all feature
 * coordinates adjusted accordingly.
 *
 * The function is zero-dependency and side-effect-free so it can be unit-tested
 * in plain Node without bundling Obsidian.
 */

import type { Feature, Plasmid } from "./types";
import { sanitizeChangedGenBankTranslations } from "./genbank-qualifiers";

export interface RotateResult {
  ok: boolean;
  error?: string;
  plasmid?: Plasmid;
}

/**
 * Rotate a circular plasmid so that `newOrigin` (1-based) becomes position 1.
 *
 * Returns a new Plasmid with:
 *   - rotated sequence (if present): `seq.slice(newOrigin-1) + seq.slice(0, newOrigin-1)`
 *   - adjusted feature coordinates via modular arithmetic
 *   - same name, length, and topology
 *
 * Returns `{ ok: false, error }` for:
 *   - linear plasmids
 *   - newOrigin out of range [1, plasmid.length]
 *   - sequence missing
 */
export function rotateOrigin(plasmid: Plasmid, newOrigin: number): RotateResult {
  // ── Validation ─────────────────────────────────────────────────────────────
  if (!plasmid || typeof plasmid !== "object") {
    return { ok: false, error: "Rotate origin requires a plasmid object." };
  }
  if (plasmid.multipart) return { ok: false, error: MULTIPART_TRANSFORM_REFUSAL };
  if (plasmid.topology !== "circular") {
    return { ok: false, error: "Rotate origin only works on circular plasmids." };
  }
  if (!Number.isSafeInteger(plasmid.length) || plasmid.length < 1) {
    return { ok: false, error: "Plasmid length must be a positive safe integer." };
  }
  if (!Number.isSafeInteger(newOrigin) || newOrigin < 1 || newOrigin > plasmid.length) {
    return {
      ok: false,
      error: `New origin ${newOrigin} is out of range [1..${plasmid.length}].`,
    };
  }
  if (!plasmid.sequence) {
    return { ok: false, error: "Plasmid has no sequence. Add a sequence: field before rotating." };
  }
  if (plasmid.sequence.length !== plasmid.length) {
    return { ok: false, error: "Plasmid sequence length must match the declared plasmid length." };
  }
  if (!/^[ACGTNRYSWKMBDHV]+$/i.test(plasmid.sequence)) {
    return { ok: false, error: "Plasmid sequence must contain only DNA IUPAC characters." };
  }
  if (!Array.isArray(plasmid.features)) {
    return { ok: false, error: "Plasmid features must be an array." };
  }
  for (let index = 0; index < plasmid.features.length; index++) {
    const feature = plasmid.features[index];
    if (
      !feature
      || typeof feature !== "object"
      || !Number.isSafeInteger(feature.start)
      || !Number.isSafeInteger(feature.end)
      || feature.start < 1
      || feature.start > plasmid.length
      || feature.end < 1
      || feature.end > plasmid.length
      || (feature.strand !== 1 && feature.strand !== -1 && feature.strand !== 0)
    ) {
      return {
        ok: false,
        error: `Feature ${index + 1} has invalid coordinates or strand.`,
      };
    }
  }

  // ── No-op shortcut ─────────────────────────────────────────────────────────
  if (newOrigin === 1) {
    // Nothing moves: only bound claims, which check themselves, are rechecked.
    return {
      ok: true,
      plasmid: sanitizeChangedGenBankTranslations(plasmid, {
        ...plasmid,
        features: plasmid.features.map((f) => ({ ...f })),
      }),
    };
  }

  // ── Rotate sequence ────────────────────────────────────────────────────────
  const seq = plasmid.sequence;
  const rotatedSeq = seq.slice(newOrigin - 1) + seq.slice(0, newOrigin - 1);

  // ── Adjust feature coordinates ─────────────────────────────────────────────
  //
  // For each 1-based coordinate `pos` on the original plasmid, its new
  // 1-based position after rotation is:
  //
  //   newPos = ((pos - newOrigin + plasmid.length) % plasmid.length) + 1
  //
  // This works correctly for all positions including the boundaries:
  //   - pos == newOrigin → newPos == 1
  //   - pos == newOrigin - 1 (last base) → newPos == plasmid.length
  //
  // Features that previously spanned (or did not span) the old origin may
  // wrap after rotation — that is correct and expected. The parser already
  // supports origin-wrapping features (start > end on circular plasmids).
  const L = plasmid.length;

  const rotateCoord = (pos: number): number =>
    ((pos - newOrigin + L) % L) + 1;

  const rotatedFeatures: Feature[] = plasmid.features.map((f) => ({
    ...f,
    start: rotateCoord(f.start),
    end: rotateCoord(f.end),
  }));

  return {
    ok: true,
    plasmid: sanitizeChangedGenBankTranslations(plasmid, {
      ...plasmid,
      sequence: rotatedSeq,
      features: rotatedFeatures,
    }),
  };
}
