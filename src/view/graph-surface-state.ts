/**
 * Class toggles for the state of the graph dialogs' canvases, hover cards and menus.
 * The matching rules sit in styles.css (`molbio-canvas-*`, `molbio-popover-fade`).
 */

/** How a graph canvas is shown: not at all, fully, or as its stylesheet default. */
export type CanvasFade = "blank" | "shown" | "default";

/**
 * Sets the canvas to a fixed state and drops any opacity a paint frame set.
 * Later paint frames may still write an in-between opacity, which wins over the class.
 */
export function setCanvasFade(canvas: HTMLElement, fade: CanvasFade): void {
  canvas.style.removeProperty("opacity");
  canvas.classList.toggle("molbio-canvas-blank", fade === "blank");
  canvas.classList.toggle("molbio-canvas-shown", fade === "shown");
}

/** Shows the pointing-hand cursor over a canvas while the pointer is on a node or edge. */
export function setCanvasPointer(canvas: HTMLElement, pointer: boolean): void {
  canvas.classList.toggle("molbio-canvas-pointer", pointer);
}

/**
 * Fades a hover card in or out. The card must carry the `molbio-popover-fade` class,
 * which starts it transparent and click-through.
 */
export function setHoverCardVisible(card: HTMLElement, visible: boolean): void {
  card.classList.toggle("is-visible", visible);
}

/** Opens or dismisses a popover menu that carries the `molbio-popover-fade` class. */
export function setPopoverInteractive(menu: HTMLElement, open: boolean): void {
  menu.classList.toggle("is-interactive", open);
}

/** Whether a popover menu is open. */
export function isPopoverInteractive(menu: HTMLElement): boolean {
  return menu.classList.contains("is-interactive");
}
