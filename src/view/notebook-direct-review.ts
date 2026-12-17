import { reviewedFeatureKey, type MolBioVerificationRecord, type SangerReviewedFeature } from "../plasmid/identity";
import { parsePlasmidBlock } from "../plasmid/parse";
import { directReviewFingerprint, STORED_FINGERPRINT } from "./direct-review-standing";
import { extractFirstPlasmidBlock } from "../vault-utils";

/** The fingerprint a direct review stores for the reference block it was made against. */
export function directReviewReferenceFingerprint(block: string | null | undefined, feature?: SangerReviewedFeature): string | undefined {
  const parsed = block ? parsePlasmidBlock(block) : undefined;
  if (!parsed?.ok || !parsed.plasmid.sequence) return undefined;
  if (feature && parsed.plasmid.features.filter(f => reviewedFeatureKey(f) === reviewedFeatureKey(feature)).length !== 1) return undefined;
  return directReviewFingerprint({ topology: parsed.plasmid.topology, sequence: parsed.plasmid.sequence });
}

/**
 * Whether a direct review saved in its own construct still stands for the reference `source` holds now. `undefined` when the
 * review carries no fingerprint this code reads (it was saved earlier, or by a newer version): it stays historical and is
 * never judged from today's DNA.
 */
export function compareDirectReviewReference(review: Pick<MolBioVerificationRecord, "referenceFingerprint" | "reviewedFeature">, source: string): boolean | undefined {
  const stored = review.referenceFingerprint;
  if (typeof stored !== "string" || !STORED_FINGERPRINT.test(stored)) return;
  return directReviewReferenceFingerprint(extractFirstPlasmidBlock(source), review.reviewedFeature) === stored;
}
