/**
 * True while first-run UI must wait: a dialog is open in the main window, or
 * another window has focus. Obsidian opens a dialog in the focused window, and
 * Settings can have a window of its own, where Welcome and the Home it opens
 * would sit out of sight.
 */
export function startupWelcomeBlocked(main: Window, active: Window): boolean {
  return active !== main || main.document.querySelector(".modal-container .modal") !== null;
}

/**
 * Advance the first-run welcome gate by one polling tick.
 *
 * Obsidian can display a vault-trust or other host-owned modal while plugins
 * finish loading.  Requiring consecutive clear checks prevents MolBio from
 * opening an actionable welcome surface above that trust decision.
 */
export function nextStartupWelcomeGateTick(
  consecutiveClearChecks: number,
  hasBlockingModal: boolean,
  requiredClearChecks = 2,
): { consecutiveClearChecks: number; ready: boolean } {
  const required = Number.isSafeInteger(requiredClearChecks) && requiredClearChecks > 0
    ? requiredClearChecks
    : 2;
  if (hasBlockingModal) {
    return { consecutiveClearChecks: 0, ready: false };
  }
  const next = Math.max(0, consecutiveClearChecks) + 1;
  return { consecutiveClearChecks: next, ready: next >= required };
}

export interface StartupWelcomeOptions {
  main: Window;
  /** The focused window, where Obsidian opens a dialog: `activeWindow`. */
  active: () => Window;
  /** True once Welcome is no longer wanted. */
  done: () => boolean;
  /**
   * Prepare Welcome, then ask `canOpen` just before it opens. Resolves false
   * when `canOpen` said no, so the gate waits again.
   */
  open: (canOpen: () => boolean) => Promise<boolean>;
}

/**
 * Open first-run Welcome after two clear checks 250 ms apart, and check once
 * more after its preparation, which reads the vault. Checks repeat only while
 * the main window has focus. Otherwise the main window's focus or visibility
 * change starts them again. Returns the stop function to run on unload.
 */
export function startStartupWelcome(options: StartupWelcomeOptions): () => void {
  const { main, active, done } = options;
  let clearChecks = 0;
  let timer = 0;
  let preparing = false;
  let stopped = false;
  const schedule = (): void => {
    if (!stopped && !preparing && !timer) timer = main.setTimeout(tick, 250);
  };
  const stop = (): void => {
    stopped = true;
    main.clearTimeout(timer);
    main.removeEventListener("focus", schedule);
    main.document.removeEventListener("visibilitychange", schedule);
  };
  function tick(): void {
    timer = 0;
    if (done()) return stop();
    const gate = nextStartupWelcomeGateTick(clearChecks, startupWelcomeBlocked(main, active()));
    clearChecks = gate.consecutiveClearChecks;
    if (!gate.ready) {
      if (active() === main) schedule();
      return;
    }
    preparing = true;
    options.open(() => !stopped && !done() && !startupWelcomeBlocked(main, active())).then((opened) => {
      preparing = false;
      clearChecks = 0;
      if (opened) stop();
      else if (active() === main) schedule();
    }, stop);
  }
  main.addEventListener("focus", schedule);
  main.document.addEventListener("visibilitychange", schedule);
  schedule();
  return stop;
}
