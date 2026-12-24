/**
 * A source picker that is showing its whole-name mark watches the name's width. Each picker registers how to stop
 * that here, so a dialog can stop every picker inside it when it closes, without importing the picker itself.
 *
 * A running watch is also held by the dialog frame the picker sat in when the watch started. A dialog may empty
 * its content before the shared close runs (or rebuild it while open), which takes the picker out of the document;
 * the frame still knows every watch started inside it, so the close stops them all whether or not the picker is
 * still there to be found.
 */
const releases = new WeakMap<HTMLElement, () => void>();
const watchesByFrame = new WeakMap<Element, Set<() => void>>();

export function registerFuzzySourcePickerRelease(button: HTMLElement, release: () => void): void {
  releases.set(button, release);
}

/**
 * Note that the picker's width watch is running, so the dialog frame holding the picker can stop it on close.
 * Returns the call that drops the note again (the watch stopped by itself). A picker outside a dialog is not held.
 */
export function holdFuzzySourcePickerWatch(button: HTMLElement, stop: () => void): () => void {
  const frame = button.closest(".modal");
  if (!frame) return () => {};
  let held = watchesByFrame.get(frame);
  if (!held) watchesByFrame.set(frame, held = new Set());
  held.add(stop);
  return () => { held?.delete(stop); };
}

/** Stop the width watch of every source picker inside `root` (a dialog that is closing). */
export function releaseFuzzySourcePickersIn(root: ParentNode): void {
  for (const button of Array.from(root.querySelectorAll<HTMLElement>("button.molbio-fuzzy-source-picker"))) {
    releases.get(button)?.();
  }
  const held = watchesByFrame.get(root as Element);
  if (!held) return;
  watchesByFrame.delete(root as Element);
  for (const stop of Array.from(held)) stop();
}
