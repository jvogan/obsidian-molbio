import { isMacOS } from "../util/platform";

/**
 * Minimal runtime shape exposed by Obsidian's Scope implementation.
 * `setTabFocusContainerEl` is present at runtime but omitted from the public
 * TypeScript declaration in some Obsidian releases.
 */
export interface ModalTabFocusScopeLike {
  tabFocusContainerEl?: HTMLElement | null;
  setTabFocusContainerEl?: (container: HTMLElement | null) => void;
}

/**
 * Disable a Modal scope's dialog-only focus trap while its controller is
 * embedded in an ItemView. Returns an idempotent restore callback for page
 * unmount/reuse.
 *
 * Keeping the keyboard Scope active is useful for controller shortcuts, but
 * retaining its original detached `.modal-container` makes Obsidian treat
 * every page control as out-of-scope and blur it on the next task.
 */
export function disableEmbeddedModalFocusTrap(
  scope: ModalTabFocusScopeLike,
): () => void {
  const previous = scope.tabFocusContainerEl ?? null;
  setScopeTabFocusContainer(scope, null);
  let restored = false;
  return () => {
    if (restored) return;
    restored = true;
    setScopeTabFocusContainer(scope, previous);
  };
}

function setScopeTabFocusContainer(
  scope: ModalTabFocusScopeLike,
  container: HTMLElement | null,
): void {
  if (typeof scope.setTabFocusContainerEl === "function") {
    scope.setTabFocusContainerEl(container);
    return;
  }
  // Defensive fallback for compatible Scope implementations that expose the
  // field but not the setter. Current Obsidian provides both.
  scope.tabFocusContainerEl = container;
}

/** The one Obsidian command whose keys an embedded page hands on. */
export const COMMAND_PALETTE_COMMAND_ID = "command-palette:open";

export interface PageHotkeyLike { modifiers: string[]; key: string }

/** What Obsidian passes to a scope handler: the pressed modifiers ("Meta,Shift") and key. */
export interface PageKeyContextLike { modifiers?: string | null; key?: string | null; vkey?: string | null }

/** The part of Obsidian's Scope that a page uses to take keys. */
export interface PageScopeLike {
  register(
    modifiers: string[] | null,
    key: string | null,
    run: (event: KeyboardEvent, context: PageKeyContextLike) => boolean | void,
  ): unknown;
  unregister?(handler: unknown): void;
}

/** The part of the app that knows the palette's command and its hotkeys. */
export interface PageHotkeyHostLike {
  commands?: { executeCommandById?: (id: string) => boolean };
  hotkeyManager?: {
    getHotkeys?: (id: string) => PageHotkeyLike[] | undefined | null;
    getDefaultHotkeys?: (id: string) => PageHotkeyLike[] | undefined | null;
  };
}

/** "Meta,Shift" or "Shift,Meta" to one sorted, comma-joined form; "Mod" is this platform's Cmd or Ctrl. */
function modifierSet(modifiers: readonly string[] | string | null | undefined): string {
  const list = (typeof modifiers === "string" ? [modifiers] : [...(modifiers ?? [])]).flatMap((name) => name.split(","));
  return list
    .map((name) => name.trim())
    .filter(Boolean)
    .map((name) => (name === "Mod" ? (isMacOS() ? "Meta" : "Ctrl") : name))
    .sort()
    .join(",");
}

/**
 * The palette's hotkeys as they stand now: the person's own (an empty list
 * means they cleared it), else the defaults, else Mod+P when the host cannot
 * say. Read at each key press, so a hotkey changed in Settings counts at once.
 * Obsidian's baked key table is not used: it is filled lazily, and an empty one
 * would read as "no hotkey".
 */
export function currentPaletteHotkeys(app: PageHotkeyHostLike | null | undefined): PageHotkeyLike[] {
  const manager = app?.hotkeyManager;
  const custom = manager?.getHotkeys?.(COMMAND_PALETTE_COMMAND_ID);
  const defaults = manager?.getDefaultHotkeys?.(COMMAND_PALETTE_COMMAND_ID);
  return custom ?? defaults ?? (manager ? [] : [{ modifiers: ["Mod"], key: "p" }]);
}

/** Whether a key press, as Obsidian reports it, is one of the palette's hotkeys right now. */
export function isCommandPaletteKey(
  app: PageHotkeyHostLike | null | undefined,
  context: PageKeyContextLike | null | undefined,
): boolean {
  if (!context) return false;
  const pressed = modifierSet(context.modifiers);
  const names = [context.vkey, context.key].filter((name): name is string => typeof name === "string" && name.length > 0);
  return currentPaletteHotkeys(app).some((hotkey) =>
    modifierSet(hotkey.modifiers) === pressed
    && names.some((name) => name.toLowerCase() === String(hotkey.key).toLowerCase()));
}

/**
 * Let the command palette's own hotkey (Mod+P unless the person changed it)
 * work on an embedded page.
 *
 * A Modal's keyboard scope has no parent, and the page view keeps that scope
 * pushed while the page is active, so no app hotkey reaches the Notebook,
 * Library or Inventory page. One handler is added after the page has installed
 * its own, so the page's keys (Escape, Mod+Enter and the rest) keep precedence.
 * It asks at each key press whether the key is the palette's hotkey now (the
 * person's own, else the default), so a hotkey changed or cleared in Settings
 * takes effect on the page that is already open. It takes no other key: a plain letter someone bound to some
 * command stays with the page and its text fields.
 * Returns an idempotent removal for page unmount.
 */
export function forwardCommandPaletteHotkeys(
  scope: PageScopeLike | null | undefined,
  app: PageHotkeyHostLike | null | undefined,
): () => void {
  if (!scope || typeof scope.register !== "function" || !app) return () => {};
  const handler = scope.register(null, null, (_event, context) => {
    if (!isCommandPaletteKey(app, context)) return true;
    app.commands?.executeCommandById?.(COMMAND_PALETTE_COMMAND_ID);
    return false;
  });
  let removed = false;
  return () => {
    if (removed) return;
    removed = true;
    scope.unregister?.(handler);
  };
}
