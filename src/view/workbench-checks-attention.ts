import type { Plasmid } from "../plasmid/types";
import { findLibraryAnnotationUpdates } from "../plasmid/library-annotation-updates";
import type { ActivityEntry } from "./activity-log";
import { buildWorkbenchWorkflowReviewCards } from "./molecular-workbench-results";

/**
 * What the Checks panel asks the reader to look at: a workflow output that
 * carries warnings (the Review list), and a saved annotation that has an update
 * from the current library (the Annotation review prompt). The Inspector's
 * Checks tab shows one quiet mark while either exists, on the strip and on the
 * open tab, so it is not found only by opening the panel.
 */
export interface ChecksAttentionInput {
  /** The note's activity log, or null while it has not been read yet. */
  entries: readonly ActivityEntry[] | null;
  plasmid: Plasmid | null;
  /** The panel offers annotation review only for a plasmid in a source note. */
  hasSourceNote: boolean;
  sourceEntity: string;
  sourcePath: string;
}

/**
 * Annotation updates are a property of the construct alone, and finding them reads every feature's
 * bases, so each construct is worked out once and the result kept with it. Activity elsewhere in the
 * vault then recounts only the workflow part.
 */
const annotationUpdateCounts = new WeakMap<Plasmid, number>();

function annotationUpdateCount(plasmid: Plasmid): number {
  let count = annotationUpdateCounts.get(plasmid);
  if (count === undefined) {
    count = findLibraryAnnotationUpdates(plasmid).length;
    annotationUpdateCounts.set(plasmid, count);
  }
  return count;
}

export function countChecksAttention(input: ChecksAttentionInput): number {
  const workflow = input.entries
    ? buildWorkbenchWorkflowReviewCards({
      entries: input.entries,
      sourceEntity: input.sourceEntity,
      sourcePath: input.sourcePath,
    }).filter((card) => card.warnings.length > 0).length
    : 0;
  const annotation = input.plasmid && input.hasSourceNote ? annotationUpdateCount(input.plasmid) : 0;
  return workflow + annotation;
}

/** Runs `run` when the window is idle (soon, where it has no idle callback). */
export function runWhenIdle(win: Window | null, run: () => void): void {
  const idle = (win as (Window & { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number }) | null)
    ?.requestIdleCallback;
  if (win && typeof idle === "function") idle.call(win, run, { timeout: 2000 });
  else (win ?? globalThis).setTimeout(run, 100);
}
