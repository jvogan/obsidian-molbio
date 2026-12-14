import type { Feature, Plasmid } from "./types";

// The leading "cannot preserve multipart" sentence is a stable message; only the tail is plain language.
export const MULTIPART_TRANSFORM_REFUSAL = "This operation cannot preserve multipart annotations (joined GenBank features). Export the original, or remove the joined annotations from the note first. The original stays in the archive.";
/** Retained inactive records are guarded too, so a transform cannot erase stale evidence. */
export function assertNoMultipartTransform(p: Pick<Plasmid, "multipart">): void {
  if (p.multipart) throw new Error(MULTIPART_TRANSFORM_REFUSAL);
}

/** Paint-only intervals must never become persisted, editable Feature rows. */
export function assertNoMultipartProjections(features: readonly Feature[]): void {
  if (features.some(f => "multipartRecordId" in f)) throw new Error("Joined annotation parts are read-only. Inspect the whole joined annotation, or export the original.");
}

/** Read-only outputs omit joined records rather than moving their parts. */
export const MULTIPART_OMISSION = "Multipart annotations are not carried into this result.";
