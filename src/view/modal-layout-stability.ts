/**
 * Layout helpers for start-up dialogs whose content grows after they open:
 * a disclosure expands, a live preview appears. Obsidian centers `.modal`
 * in its container, so growth moves the whole dialog up by half the added
 * height and slides its buttons out from under the pointer.
 */

export const MODAL_ANCHOR_TOP_CLASS = "molbio-modal-container--anchor-top";

interface AnchorableModal {
  containerEl?: HTMLElement;
  modalEl?: HTMLElement;
}

/**
 * Take a resizable frame out of its centred flex layout before the native
 * grip changes its size. Preserve the rendered box (including fractional
 * pixels), so its top/left and the held corner do not jump at pointerdown.
 * Keep the pinned box inside a shrinking viewport/container between drags.
 * The caller begins each grip drag and releases the pin on close.
 */
export function pinModalForResize(modalEl: HTMLElement): { beginDrag: () => void; release: () => void } {
  const rect = modalEl.getBoundingClientRect();
  const properties = ["left", "top"];
  const previous = properties.map((name) => ({
    name,
    value: modalEl.style.getPropertyValue(name),
    priority: modalEl.style.getPropertyPriority(name),
  }));
  modalEl.style.width = `${rect.width}px`;
  modalEl.style.height = `${rect.height}px`;
  modalEl.classList.add("molbio-modal-pinned");
  modalEl.style.left = `${rect.left}px`;
  modalEl.style.top = `${rect.top}px`;
  const win = modalEl.ownerDocument.defaultView;
  const container = modalEl.parentElement;
  let dragging = false;
  let released = false;
  const clamp = (): void => {
    if (released || dragging || !win || !modalEl.isConnected) return;
    let left = 0;
    let top = 0;
    let right = win.innerWidth;
    let bottom = win.innerHeight;
    if (!(right > 0 && bottom > 0)) return;
    const bounds = container?.getBoundingClientRect();
    if (bounds && bounds.width > 0 && bounds.height > 0) {
      left = Math.max(left, bounds.left);
      top = Math.max(top, bounds.top);
      right = Math.min(right, bounds.right);
      bottom = Math.min(bottom, bounds.bottom);
    }
    const availableWidth = right - left;
    const availableHeight = bottom - top;
    if (!(availableWidth > 0 && availableHeight > 0)) return;
    const box = modalEl.getBoundingClientRect();
    // Move first: preserve the user's size whenever translation alone fits.
    modalEl.style.left = `${Math.max(left, Math.min(box.left, right - box.width))}px`;
    modalEl.style.top = `${Math.max(top, Math.min(box.top, bottom - box.height))}px`;
    if (box.width > availableWidth || box.height > availableHeight) {
      const style = win.getComputedStyle(modalEl);
      if (box.width > availableWidth) {
        modalEl.style.width = `${Math.max(availableWidth, parseFloat(style.minWidth) || 0)}px`;
      }
      if (box.height > availableHeight) {
        modalEl.style.height = `${Math.max(availableHeight, parseFloat(style.minHeight) || 0)}px`;
      }
    }
  };
  const endDrag = (): void => {
    if (!dragging) return;
    dragging = false;
    clamp();
  };
  win?.addEventListener("resize", clamp);
  win?.addEventListener("pointerup", endDrag, true);
  win?.addEventListener("pointercancel", endDrag, true);
  win?.addEventListener("mouseup", endDrag, true);
  win?.addEventListener("blur", endDrag);
  const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(clamp) : null;
  if (container) observer?.observe(container);
  return {
    beginDrag: () => { dragging = true; },
    release: () => {
      released = true;
      modalEl.classList.remove("molbio-modal-pinned");
      observer?.disconnect();
      win?.removeEventListener("resize", clamp);
      win?.removeEventListener("pointerup", endDrag, true);
      win?.removeEventListener("pointercancel", endDrag, true);
      win?.removeEventListener("mouseup", endDrag, true);
      win?.removeEventListener("blur", endDrag);
      for (const { name, value, priority } of previous) {
        if (value) modalEl.style.setProperty(name, value, priority);
        else modalEl.style.removeProperty(name);
      }
    },
  };
}

/**
 * Pin the dialog's top edge where it first rendered, so later growth extends
 * it downward only. Call after the first render of each open with `reset`,
 * which re-measures from the centered position; a plain call on re-render
 * keeps the existing pin.
 */
export function anchorModalTop(modal: AnchorableModal, options: { reset?: boolean } = {}): void {
  const { containerEl, modalEl } = modal;
  // The dialog's own window: in a pop-out the viewport units the pin is applied in are the pop-out's, not the main window's.
  const win = modalEl?.ownerDocument?.defaultView ?? containerEl?.ownerDocument?.defaultView ?? (typeof window !== "undefined" ? window : null);
  const viewport = win ? win.innerHeight : 0;
  if (!(viewport > 0) || !containerEl?.isConnected || !modalEl?.isConnected) return;
  if (!containerEl.classList || !modalEl.classList || typeof containerEl.style?.setProperty !== "function") return;
  if (modalEl.classList.contains("molbio-embedded-page")) return;
  if (!options.reset && containerEl.classList.contains(MODAL_ANCHOR_TOP_CLASS)) return;
  containerEl.classList.remove(MODAL_ANCHOR_TOP_CLASS);
  // offsetTop ignores the entrance animation's transform.
  const top = Math.max(0, modalEl.offsetTop);
  containerEl.style.setProperty("--molbio-modal-anchor-top", `${((top / viewport) * 100).toFixed(2)}vh`);
  containerEl.classList.add(MODAL_ANCHOR_TOP_CLASS);
}

/**
 * Hold a multi-step dialog at one height from its first step change on, so
 * the footer and its buttons stay where they are as the steps change. Until
 * then the dialog sizes to its content, so the first step's own results
 * (a digest table, a chosen source) still fit. At the first step change the
 * frame takes the height of its tallest built step, each measured alone and
 * capped by the frame's max-height; a longer step scrolls inside the body.
 * Later calls keep that height, and a frame the user resized keeps the
 * user's size. `footers` are the steps' action rows: an inactive step holds
 * its row in its body, but the frame shows only the active step's row.
 */
export function holdStepHeight(
  modal: AnchorableModal,
  steps: readonly HTMLElement[],
  footers: readonly (HTMLElement | null)[] = [],
  /** A dialog that keeps the box it opened at (measured before the step changed): a longer step scrolls inside the body. */
  openedHeight?: number,
): void {
  const { modalEl } = modal;
  if (!modalEl?.isConnected || !modalEl.dataset || typeof modalEl.style?.setProperty !== "function") return;
  if (modalEl.classList.contains("molbio-embedded-page")) return;
  if (modalEl.dataset.molbioStepHeight || modalEl.style.height) return;
  if (openedHeight && openedHeight > 0) {
    const held = `${openedHeight}px`;
    modalEl.style.height = held;
    modalEl.dataset.molbioStepHeight = held;
    return;
  }
  const shown = steps.filter((step) => !step.classList.contains("is-hidden"));
  // offsetHeight rounds; holding a rounded height moved the footer by a
  // fraction of a pixel at the first step change. Keep the measured fraction.
  const measure = (): number => modalEl.getBoundingClientRect?.().height || modalEl.offsetHeight;
  let tallest = measure();
  for (const step of steps) {
    if (shown.includes(step) || !step.isConnected) continue;
    // Class and style changes undone before the next frame never paint.
    const ownFooters = footers.filter((row): row is HTMLElement => !!row && step.contains(row));
    for (const other of shown) other.classList.add("is-hidden");
    for (const row of ownFooters) row.hide();
    step.classList.remove("is-hidden");
    tallest = Math.max(tallest, measure());
    step.classList.add("is-hidden");
    for (const row of ownFooters) row.style.removeProperty("display");
    for (const other of shown) other.classList.remove("is-hidden");
  }
  if (!(tallest > 0)) return;
  const height = `${tallest}px`;
  modalEl.style.height = height;
  modalEl.dataset.molbioStepHeight = height;
}

/**
 * Drop a held step height, so a reopened dialog sizes to its content again.
 * A success panel is its own screen, so it passes `userHeight` to drop a
 * height the user dragged as well; a repaint mid-wizard keeps that height.
 */
export function releaseStepHeight(modal: AnchorableModal, options: { userHeight?: boolean } = {}): void {
  const { modalEl } = modal;
  if (!modalEl) return;
  const held = modalEl.dataset?.molbioStepHeight;
  if (options.userHeight || (held && modalEl.style.height === held)) modalEl.style.removeProperty("height");
  if (held) delete modalEl.dataset.molbioStepHeight;
}

/**
 * Publish the content column's side insets (padding plus the reserved
 * scrollbar gutter) on the frame, so a footer docked below `.modal-content`
 * can span the same column instead of overhanging it on the right.
 */
export function publishContentInsets(modal: { modalEl?: HTMLElement; contentEl?: HTMLElement }): void {
  const { modalEl, contentEl } = modal;
  if (typeof getComputedStyle !== "function" || !modalEl?.isConnected || !contentEl?.isConnected) return;
  if (typeof modalEl.style?.setProperty !== "function") return;
  const style = getComputedStyle(contentEl);
  const px = (value: string): number => Number.parseFloat(value) || 0;
  const gutter = Math.max(
    0,
    contentEl.offsetWidth - contentEl.clientWidth - px(style.borderLeftWidth) - px(style.borderRightWidth),
  );
  const startGutter = style.scrollbarGutter?.includes("both-edges") ? gutter / 2 : 0;
  modalEl.style.setProperty("--molbio-content-inset-start", `${startGutter + px(style.paddingLeft) + px(style.borderLeftWidth)}px`);
  modalEl.style.setProperty("--molbio-content-inset-end", `${gutter - startGutter + px(style.paddingRight) + px(style.borderRightWidth)}px`);
}
