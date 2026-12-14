/**
 * shortcuts-toggle.ts — Idempotent toggle FSM for the shortcuts modal.
 *
 * Cmd+Shift+/ (and the Mod+Shift+H alias) used to ALWAYS
 * construct a fresh ShortcutsModal and call .open(), so a second
 * invocation stacked a duplicate modal on top of the first. Only the
 * topmost dialog responded to Esc; the original got orphaned underneath
 * and the chord effectively broke until the user manually closed every
 * copy.
 *
 * The fix is idempotency: hold the live instance on a tiny state object,
 * close it on a repeat invocation, and clear the ref when the modal
 * closes by any other means (Esc, X button, click-outside, programmatic
 * close from a `Rebind` deep-link). The toggle logic lives here as a
 * pure helper so we can unit-test it without booting Obsidian — main.ts
 * stores the state on the plugin and wires the command callback to call
 * `runShortcutsToggle` with a factory that lazy-imports the modal.
 */

/**
 * Minimal contract the toggle helper needs from a modal. The real
 * ShortcutsModal satisfies it via the Obsidian Modal lifecycle, but the
 * narrow shape lets us swap a mock in tests without spinning up DOM.
 */
export interface ToggleableModal {
  /** Trigger close. The wrapper installed in `runShortcutsToggle`
   * intercepts the resulting `onClose` invocation to null the state
   * ref, so callers don't need to mutate state by hand. */
  close(): void;
  /** Replaceable so the toggle helper can interpose a ref-clearing
   * wrapper around whatever the modal's own lifecycle handler does. */
  onClose: () => void;
  /** Show the modal. Called once per opened instance. */
  open(): void;
}

/** Mutable holder so callers can keep the live instance on the plugin
 * (or any other long-lived context) across command invocations. */
export interface ToggleState {
  current: ToggleableModal | null;
  /**
   * In-flight guard against double-firing the chord while the lazy
   * import is still resolving. Without this guard a fast
   * Cmd+Shift+/ Cmd+Shift+/ double-press would race past the
   * `current === null` check and still stack two modals.
   */
  opening: boolean;
}

export function createToggleState(): ToggleState {
  return { current: null, opening: false };
}

/**
 * Run one tick of the toggle FSM.
 *
 * Behaviour matrix:
 * - `current = null`, `opening = false` → invoke `factory`, install
 *   the onClose ref-clear wrapper, set `current`, call `open()`.
 * - `current = null`, `opening = true` → no-op (a previous tick is
 *   still in the async lazy-import; the chord was double-fired before
 *   the modal actually opened).
 * - `current != null` → call `current.close()` and return. The
 *   ref-clear wrapper installed at open time nulls `current` once
 *   Obsidian finishes the close transition.
 *
 * The factory may return `null` when the lazy import fails — the
 * `lazyOpen` helper in main.ts already surfaced a Notice in that case,
 * so the toggle just silently exits and leaves state untouched.
 */
export async function runShortcutsToggle(
  state: ToggleState,
  factory: () => Promise<ToggleableModal | null>,
): Promise<void> {
  // Idempotency: an existing instance gets closed, never duplicated.
  if (state.current) {
    state.current.close();
    return;
  }
  // In-flight guard: drop the second chord while the first is still
  // resolving its lazy import.
  if (state.opening) return;
  state.opening = true;
  try {
    const modal = await factory();
    if (!modal) return;
    // Wrap onClose so any close path (Esc, X button, click-outside,
    // programmatic .close()) clears our ref. We chain the original
    // implementation so a11y teardown in MolBioModal still runs.
    const prevOnClose = modal.onClose.bind(modal);
    modal.onClose = (): void => {
      try {
        prevOnClose();
      } finally {
        if (state.current === modal) state.current = null;
      }
    };
    state.current = modal;
    modal.open();
  } finally {
    state.opening = false;
  }
}
