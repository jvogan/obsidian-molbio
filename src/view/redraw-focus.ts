/**
 * Keyboard focus across a redraw that replaces a container's children.
 *
 * A control that is rebuilt is a new element, so the one the person was on is gone and focus falls to the page.
 * This captures the focused control just before the redraw, finds its rebuilt twin right after, and gives
 * focus back, synchronously, so nothing is deferred and nothing can overrule a later choice. It does nothing
 * unless focus is inside the container, and it never moves focus that has already landed somewhere real.
 */

const CONTROLS = "button, a[href], input, select, textarea, summary, [tabindex]";

/** A pane may contain controls constructed in a different window. */
export function isSelectionControl(element: Element | null): element is HTMLInputElement | HTMLTextAreaElement {
  return element?.namespaceURI === "http://www.w3.org/1999/xhtml"
    && (element.localName === "input" || element.localName === "textarea");
}

export interface RedrawFocusOptions {
  /** With no twin, take the control now at the same place in the container (or the last one). */
  neighbour?: boolean;
  /** The last resort, for a container left with no control to take. */
  fallback?: () => HTMLElement | null | undefined;
}

/** What names a control across a redraw: its element, role, label and classes. Counts and "is-*" states change; those are left out. */
function controlKey(element: HTMLElement): string {
  const label = element.getAttribute("aria-label") ?? element.textContent?.trim() ?? "";
  const classes = Array.from(element.classList).filter(name => !name.startsWith("is-")).join(" ");
  return `${element.tagName}|${element.getAttribute("role") ?? ""}|${classes}|${label}`;
}

export function redrawKeepingFocus(
  container: HTMLElement | null | undefined, draw: () => void, options: RedrawFocusOptions = {},
): void {
  const doc = container?.ownerDocument;
  const active = doc?.activeElement as HTMLElement | null | undefined;
  if (!container || !doc || !active || active === container || !container.contains(active)) { draw(); return; }
  const before = Array.from(container.querySelectorAll<HTMLElement>(CONTROLS));
  const index = before.indexOf(active);
  const key = controlKey(active);
  // Several controls can share a label (every review card has a "Report"), so the place among them is part of the name.
  const ordinal = before.slice(0, Math.max(index, 0)).filter(element => controlKey(element) === key).length;
  draw();
  // The draw kept the same element, so focus never left it.
  if (active.isConnected) return;
  // Focus that landed on a real element is a choice the draw made: leave it.
  const now = doc.activeElement;
  if (now && now !== doc.body) return;
  const after = Array.from(container.querySelectorAll<HTMLElement>(CONTROLS));
  const twins = after.filter(element => controlKey(element) === key);
  const target = twins[Math.min(ordinal, twins.length - 1)]
    ?? (options.neighbour ? after[Math.min(Math.max(index, 0), after.length - 1)] : undefined)
    ?? options.fallback?.();
  target?.focus({ preventScroll: true });
}
