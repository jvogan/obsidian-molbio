import type { MolBioVerificationRecord, MolBioVerificationStatus } from "../plasmid/identity";
import { computeSangerReferenceFingerprint } from "../plasmid/sanger-msa";
import type { Plasmid } from "../plasmid/types";

// A direct review stores `molbio-verification-reference-fingerprint`: the bases and topology of the reference it was made
// against, with a version in front so the function that makes it can change later. Saving a review rewrites the construct it
// reviewed, so the note's own revision cannot say whether its DNA changed afterwards; this can, also after a restart.
export const FINGERPRINT_VERSION = "v1:";
export const STORED_FINGERPRINT = /^v1:sha256:[0-9a-f]{64}$/;

/** The fingerprint a direct review stores for a reference's bases and topology. */
export function directReviewFingerprint(plasmid: { topology: Plasmid["topology"]; sequence: string }): string {
  return FINGERPRINT_VERSION + computeSangerReferenceFingerprint({ topology: plasmid.topology, sequence: plasmid.sequence });
}

/** Standing for a surface which has the construct source but has not checked the trace. */
export type SavedReviewStanding = "reviewed-earlier" | "evidence-unchecked";

export function savedReviewStanding(
  review: MolBioVerificationRecord | null | undefined,
  plasmid: Pick<Plasmid, "sequence" | "topology"> | null | undefined,
): SavedReviewStanding | undefined {
  if (!review || review.status === "unverified" || review.needsReview) return;
  const sources = review.reviewedSources?.filter(source => source.kind === "text") ?? [];
  const stamped = !!(review.referenceFingerprint || review.verifiedAt || review.traceFile || sources.length);
  if (stamped && (!plasmid?.sequence || sources.length !== 1 || !review.referenceFingerprint ||
    review.referenceFingerprint !== directReviewFingerprint({ sequence: plasmid.sequence, topology: plasmid.topology }))) return "reviewed-earlier";
  return "evidence-unchecked";
}

export function savedReviewStandingLabel(standing: SavedReviewStanding): string {
  return standing === "reviewed-earlier" ? "Reviewed earlier" : "Saved verdict · evidence unchecked";
}

export function projectSavedVerification(review: MolBioVerificationRecord | null | undefined, plasmid: Plasmid): {
  verificationStatus: MolBioVerificationStatus;
  verificationStanding?: SavedReviewStanding;
  savedVerificationStatus?: MolBioVerificationStatus;
} {
  // Earlier policies downgraded a recorded verification to a review warning.
  if (review?.needsReview) return { verificationStatus: "warning", verificationStanding: "reviewed-earlier", savedVerificationStatus: "verified" };
  const verificationStanding = savedReviewStanding(review, plasmid);
  if (review && verificationStanding) return { verificationStatus: "unverified", verificationStanding, savedVerificationStatus: review.status };
  return { verificationStatus: review?.status ?? "unverified" };
}
