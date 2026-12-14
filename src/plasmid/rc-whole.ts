import { assertNoMultipartTransform } from "./multipart-guard";
/**
 * rc-whole.ts — reverse-complement a whole plasmid, flipping features in place.
 *
 * Takes a Plasmid and returns a new Plasmid whose:
 *   - sequence is the reverse-complement of the original
 *   - each feature is strand-flipped (+1 ↔ -1, 0 stays 0)
 *   - each feature's coords are remapped via start' = length - end + 1
 *     and end' = length - start + 1 (matches the existing linear-map
 *     remapping used in extractRange for -1 strand features, but applied to
 *     feature bounds themselves)
 *
 * Sequence and feature geometry are lossless and their own inverse.
 * Imported coding claims are checked against the resulting context; unsafe
 * claims can be retired to provenance rather than copied as active qualifiers.
 *
 * Origin-wrapping features (start > end on circular plasmids) are supported —
 * they map to new wrap-around features with the swapped bounds.
 */

import type { Plasmid, Feature } from "./types";
import { reverseComplement } from "./bio";
import { sanitizeChangedGenBankTranslations } from "./genbank-qualifiers";

export function reverseComplementPlasmid(p: Plasmid): Plasmid {
  assertNoMultipartTransform(p);
  const L = p.length;
  const newSequence = p.sequence ? reverseComplement(p.sequence) : undefined;

  const newFeatures: Feature[] = p.features.map((f) => {
    const newStart = L - f.end + 1;
    const newEnd = L - f.start + 1;
    const newStrand: Feature["strand"] =
      f.strand === 1 ? -1 : f.strand === -1 ? 1 : 0;
    return {
      ...f,
      start: newStart,
      end: newEnd,
      strand: newStrand,
    };
  });

  return sanitizeChangedGenBankTranslations(p, {
    ...p,
    sequence: newSequence,
    features: newFeatures,
  });
}
