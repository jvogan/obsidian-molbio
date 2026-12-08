import type { Menu } from "obsidian";

/**
 * An Escape that closes a Workbench menu belongs to that menu alone: the selection and the status details
 * stay. Obsidian's keymap listens on the window in the capture phase, so it hides the menu before the same key
 * press reaches the map, the sequence view or the status details, and it does not mark the key as handled.
 * A tracked menu notes the key press that hid it (the window's current event while it hides) and gives focus back
 * to what opened it; each Escape handler asks about that very key press, or whether a tracked menu is still open.
 * Nothing is attached to the document: the marks sit on the menu's element and on the key event, and go with them.
 */
const MENU_ESCAPE = Symbol.for("molbio.workbench-menu-escape");
const MENU_MARK = "data-workbench-menu";

/** Marks `menu` as a Workbench menu. Call it before the menu shows, in place of `menu.onHide`. */
export function trackWorkbenchMenu(menu: Menu, opener: Element | null, onHide?: () => void): void {
  const dom = (menu as unknown as { dom?: Element }).dom;
  dom?.setAttribute(MENU_MARK, "");
  if (typeof menu.onHide !== "function") return;
  // A redraw can detach the opener before Escape. Keep its focusable ancestors now.
  const focusTargets = [opener];
  for (let ancestor = opener?.parentElement; ancestor; ancestor = ancestor.parentElement) {
    if (ancestor.hasAttribute("tabindex") || ancestor.tabIndex >= 0) focusTargets.push(ancestor);
  }
  menu.onHide(() => {
    const doc = opener?.ownerDocument ?? dom?.ownerDocument;
    const ev = doc?.defaultView?.event;
    if (ev?.type === "keydown" && (ev as KeyboardEvent).key === "Escape") {
      Object.defineProperty(ev, MENU_ESCAPE, { value: true });
      for (const target of focusTargets) {
        const focusable = target as HTMLElement | null;
        if (!focusable?.isConnected || typeof focusable.focus !== "function") continue;
        if (doc?.activeElement !== focusable) focusable.focus({ preventScroll: true });
        if (doc?.activeElement === focusable) break;
      }
    }
    onHide?.();
  });
}

/** True when this Escape key press closed a Workbench menu, or one is still open: the key is the menu's. */
export function escapeClosedMenu(ev: KeyboardEvent): boolean {
  if (ev.key !== "Escape") return false;
  if (Reflect.get(ev, MENU_ESCAPE) === true) return true;
  return Boolean((ev.target as Node | null)?.ownerDocument?.body?.querySelector(`:scope > [${MENU_MARK}]`));
}

/** Room a Workbench menu keeps from the status bar's top, and from the selected feature's name. */
const MENU_BAR_GAP = 8;
const MENU_NAME_GAP = 4;
export type MenuAvoidBounds = Pick<DOMRect, "left" | "top" | "right" | "bottom">;

/**
 * A Workbench menu keeps 8 px clear of the status bar: when its bottom would pass that line, it opens upward from
 * `from` (the pointer, or the point it was opened at), its bottom at that point. With `avoid` (the selected
 * feature's name) it opens beside the point on the side away from the name. For a title it tries the sides of the
 * title itself. If neither side fits, it opens above or below the name, and a menu taller than the room is pushed
 * to the window's top. A native menu has no element on the page; the system places it, and nothing happens.
 */
export function keepMenuAboveBar(
  menu: Menu,
  bar: Element | null | undefined,
  from: { x: number; y: number },
  avoid?: Element | { bounds: MenuAvoidBounds } | null,
  keepClear?: readonly Element[],
): void {
  const el = (menu as unknown as { dom?: HTMLElement }).dom;
  if (!el?.isConnected) return;
  const box = el.getBoundingClientRect();
  const floorBox = bar?.isConnected ? bar.getBoundingClientRect() : null;
  const overBar = floorBox !== null && box.right > floorBox.left && box.left < floorBox.right && box.top < floorBox.bottom;
  const floor = overBar && floorBox ? floorBox.top - MENU_BAR_GAP : Infinity;
  const bounds = avoid && "bounds" in avoid ? avoid.bounds : null;
  const keep = avoid && "isConnected" in avoid && avoid.isConnected ? avoid.getBoundingClientRect() : bounds;
  // Other names the menu must not cover (the map's centre title), as one box.
  const clearBoxes = (keepClear ?? []).filter((node) => node.isConnected).map((node) => node.getBoundingClientRect());
  const title = clearBoxes.length ? {
    left: Math.min(...clearBoxes.map((r) => r.left)), right: Math.max(...clearBoxes.map((r) => r.right)),
    top: Math.min(...clearBoxes.map((r) => r.top)), bottom: Math.max(...clearBoxes.map((r) => r.bottom)),
  } : null;
  if (box.bottom <= floor && keep === null && title === null) return;
  let top = box.bottom <= floor ? box.top : Math.max(0, Math.min(from.y, floor) - box.height);
  const view = el.ownerDocument.defaultView;
  const maxLeft = Math.max(0, (view?.innerWidth || Infinity) - box.width);
  const clampX = (x: number): number => Math.min(Math.max(0, x), maxLeft);
  const covers = (left: number, t: number): boolean => keep !== null
    && left < keep.right && left + box.width > keep.left && t < keep.bottom && t + box.height > keep.top;
  const right = box.left >= from.x ? box.left : clampX(from.x);
  const left = clampX(from.x - box.width - 2);
  const sides = bounds
    ? [box.left, clampX(bounds.left - box.width - MENU_NAME_GAP), clampX(bounds.right + MENU_NAME_GAP)]
    : keep !== null && (keep.left + keep.right) / 2 >= from.x ? [left, right] : [right, left];
  let x = keep === null ? null : sides.find((side) => !covers(side, top)) ?? null;
  if (x === null && keep !== null) {
    x = sides[0];
    const above = keep.top - MENU_NAME_GAP - box.height;
    const below = keep.bottom + MENU_NAME_GAP;
    top = above >= 0 ? above : below + box.height <= Math.min(floor, view?.innerHeight || Infinity) ? below : 0;
  }
  const hits = (left: number, t: number, r: { left: number; right: number; top: number; bottom: number } | null): boolean => r !== null
    && left < r.right && left + box.width > r.left && t < r.bottom && t + box.height > r.top;
  if (title !== null && hits(x ?? box.left, top, title)) {
    // Below the title, else above it, else (in a short window) beside it at the height it has; at the same
    // left, else beside the feature's name, else beside the title. Each spot is checked against the status bar.
    const room = Math.min(floor, view?.innerHeight || Infinity);
    const tops = [title.bottom + MENU_NAME_GAP, title.top - MENU_NAME_GAP - box.height, top].filter((t) => t >= 0 && t + box.height <= room);
    const overBarAt = (left: number, t: number): boolean => floorBox !== null
      && left < floorBox.right && left + box.width > floorBox.left && t + box.height > floorBox.top - MENU_BAR_GAP && t < floorBox.bottom;
    const lefts = [x ?? box.left, ...(keep ? [keep.left - MENU_NAME_GAP - box.width, keep.right + MENU_NAME_GAP] : []),
      title.left - MENU_NAME_GAP - box.width, title.right + MENU_NAME_GAP].map(clampX);
    const spot = tops.flatMap((t) => lefts.map((left) => ({ left, t })))
      .find(({ left, t }) => !hits(left, t, title) && !hits(left, t, keep) && !overBarAt(left, t));
    if (spot) { top = spot.t; x = spot.left; }
  }
  if (top !== box.top) el.style.top = `${top}px`;
  if (x !== null && x !== box.left) el.style.left = `${x}px`;
}
