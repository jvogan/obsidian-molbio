/**
 * alignment-prefill.ts — the one-shot handoff from the sequence view's
 * "Align to…" to the Pairwise alignment dialog.
 *
 * The dialog opens through the `align-sequences` command, which takes no
 * arguments, so the sequence view queues its record and region here and the
 * next dialog takes them. A request the dialog does not take within
 * `ALIGNMENT_PREFILL_MAX_AGE_MS` expires, so a later, unrelated open of the
 * dialog never inherits it. Kept free of imports so the renderer can load it.
 */

export interface AlignmentSequenceAPrefill {
  /** Vault path of the record, when the view could resolve it. */
  path: string | null;
  /** The record's parsed plasmid name; guards the region against a mismatched record. */
  name: string;
  /** 1-based `start-end` region of the record, or "" for the whole record. */
  region: string;
}

export const ALIGNMENT_PREFILL_MAX_AGE_MS = 5000;

let pending: { prefill: AlignmentSequenceAPrefill; queuedAt: number } | null = null;

export function queueAlignmentPrefill(prefill: AlignmentSequenceAPrefill, now = Date.now()): void {
  pending = { prefill, queuedAt: now };
}

export function takeAlignmentPrefill(now = Date.now()): AlignmentSequenceAPrefill | null {
  const request = pending;
  pending = null;
  if (!request || now - request.queuedAt > ALIGNMENT_PREFILL_MAX_AGE_MS) return null;
  return request.prefill;
}
