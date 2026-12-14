import type { App, Constructor, View } from "obsidian";

/** The view in the focused pane, in the main area or a sidebar; null when no pane has focus. */
export function focusedView(app: App): View | null {
  // Every view is an Object, so asking for that type returns whichever view has focus.
  return app.workspace?.getActiveViewOfType?.(Object as unknown as Constructor<View>) ?? null;
}
