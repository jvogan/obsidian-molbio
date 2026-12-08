/**
 * Relayout boundary for the sequence controls stack chrome, shared by the
 * Workbench linear pane (molecular-workbench-linear.ts) and the in-note
 * sequence view (linear-sequence-view.ts): both host the same
 * `.molbio-seq-controls-stack` markup as a block-level flex container inside
 * a plain block parent, so the same measure-and-pin approach applies to
 * either mount unchanged.
 *
 * Without a boundary, every layout invalidation inside the controls stack
 * (search count text, zoom pill label, bases-per-line select, chip toggles)
 * re-lays out the whole pane: in a profile, ~23 dirty objects out of ~4,300 at
 * 12–24 ms each. Blink only stops the invalidation walk at an element with
 * `contain: layout size` that is NOT a flex item (a flex item can never be
 * re-laid out independently of its container), and the stack's host is a flex
 * item of the pane column, so the boundary is the stack itself: a block-level
 * flex container inside a plain block host. The same change then costs well
 * under a millisecond.
 *
 * `contain: size` means the stack no longer sizes to its content, and its
 * natural height varies (the row wraps at narrow widths, the frame selector
 * and callouts come and go, the View chips expand, Obsidian's font size
 * changes). Instead of guessing a height per theme, the stack is pinned to
 * what its own children measure: with `align-content: flex-start` the flex
 * lines pack at the top of the contained box, so the natural border-box
 * height is the lowest in-flow child's bottom edge plus the stack's own
 * bottom padding. A ResizeObserver on the stack (width → wrapping) and on
 * every direct child (composition) re-measures; a MutationObserver picks up
 * children attached after mount. A label change that leaves every child's
 * size alone never fires either observer, so the rows below are untouched;
 * one that changes the natural height re-pins before paint (observer
 * callbacks run after layout and before paint), so nothing clips or jumps.
 * A hidden leaf measures nothing and unpins, so a stale height cannot survive
 * a font or theme change while the tab is hidden.
 */

export const LINEAR_CONTROLS_STACK_HEIGHT_VAR = "--molbio-linear-controls-stack-height";
export const LINEAR_CONTROLS_STACK_BOUNDED_CLASS = "is-layout-bounded";

interface ResizeObserverLike {
  observe(target: Element, options?: ResizeObserverOptions): void;
  unobserve(target: Element): void;
  disconnect(): void;
}

export type ResizeObserverConstructorLike = new (callback: ResizeObserverCallback) => ResizeObserverLike;

/**
 * Whole-pixel pin for a measured natural height. Rounds UP so a fractional
 * natural height never clips the last wrapped row; `null` means "do not pin"
 * (unmeasurable or hidden).
 */
export function pinnedControlsStackHeight(naturalHeight: number): number | null {
  if (!Number.isFinite(naturalHeight) || naturalHeight <= 0) return null;
  return Math.ceil(naturalHeight);
}

/**
 * Natural border-box height of `stack` from its in-flow children's bottom
 * edges (out-of-flow and hidden children are ignored), independent of any
 * pinned height because the lines pack at the top. `null` when nothing is
 * laid out (hidden leaf).
 */
export function naturalControlsStackHeight(stack: HTMLElement): number | null {
  const view = stack.ownerDocument?.defaultView;
  if (!view || typeof view.getComputedStyle !== "function") return null;
  const top = stack.getBoundingClientRect().top;
  let bottom = top;
  let laidOut = false;
  for (const child of Array.from(stack.children)) {
    if (!(child instanceof view.HTMLElement)) continue;
    const style = view.getComputedStyle(child);
    if (style.display === "none" || style.position === "absolute" || style.position === "fixed") continue;
    const rect = child.getBoundingClientRect();
    if (!(rect.width > 0 || rect.height > 0)) continue;
    laidOut = true;
    bottom = Math.max(bottom, rect.bottom + (parseFloat(style.marginBottom) || 0));
  }
  if (!laidOut) return null;
  const stackStyle = view.getComputedStyle(stack);
  // Non-drawing border styles have no physical width, even when a computed
  // style implementation retains the specified (or initial) width.
  const border = stackStyle.borderBottomStyle === "none" || stackStyle.borderBottomStyle === "hidden"
    ? 0 : (parseFloat(stackStyle.borderBottomWidth) || 0);
  const trailing = (parseFloat(stackStyle.paddingBottom) || 0) + border;
  return pinnedControlsStackHeight(bottom - top + trailing);
}

/**
 * Keep `stack` pinned to its measured natural height. Returns a disposer that
 * disconnects the observers and unpins. Without a ResizeObserver the stack
 * simply stays unbounded.
 */
export function installLinearControlsStackBoundary(
  stack: HTMLElement,
  ResizeObserverImpl?: ResizeObserverConstructorLike,
): () => void {
  const Impl = ResizeObserverImpl
    ?? (typeof ResizeObserver === "function" ? (ResizeObserver as ResizeObserverConstructorLike) : undefined);
  if (!Impl) return () => {};

  let pinned: number | null = null;
  const apply = (height: number | null): void => {
    if (height === pinned) return;
    pinned = height;
    if (height === null) {
      stack.classList.remove(LINEAR_CONTROLS_STACK_BOUNDED_CLASS);
      stack.style.removeProperty(LINEAR_CONTROLS_STACK_HEIGHT_VAR);
      return;
    }
    stack.style.setProperty(LINEAR_CONTROLS_STACK_HEIGHT_VAR, `${height}px`);
    stack.classList.add(LINEAR_CONTROLS_STACK_BOUNDED_CLASS);
  };
  const measure = (): void => apply(naturalControlsStackHeight(stack));

  const resize = new Impl(() => measure());
  resize.observe(stack, { box: "border-box" });
  for (const child of Array.from(stack.children)) resize.observe(child, { box: "border-box" });

  // Controls are attached to the stack after mount (search bar, jump input,
  // frame selector, chips); observe them as they arrive.
  const MutationObserverImpl = stack.ownerDocument?.defaultView?.MutationObserver
    ?? (typeof MutationObserver === "function" ? MutationObserver : undefined);
  const mutations = MutationObserverImpl
    ? new MutationObserverImpl((records) => {
      let changed = false;
      for (const record of records) {
        for (const node of Array.from(record.addedNodes)) {
          if (node.nodeType === 1) { resize.observe(node as Element, { box: "border-box" }); changed = true; }
        }
        for (const node of Array.from(record.removedNodes)) {
          if (node.nodeType === 1) { resize.unobserve(node as Element); changed = true; }
        }
      }
      if (changed) measure();
    })
    : null;
  mutations?.observe(stack, { childList: true });

  return () => {
    mutations?.disconnect();
    resize.disconnect();
    apply(null);
  };
}
