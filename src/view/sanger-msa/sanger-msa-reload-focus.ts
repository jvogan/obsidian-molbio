/** Keep an async reload's focus handoff subordinate to later user input. */
export interface SangerMsaReloadFocus {
  restore(root: HTMLElement): void;
  dispose(): void;
}

export function captureSangerMsaReloadFocus(trigger?: HTMLElement): SangerMsaReloadFocus | undefined {
  if (!trigger?.isConnected || trigger.ownerDocument.activeElement !== trigger) return undefined;
  const doc = trigger.ownerDocument;
  let retained = true;
  const cleanups: (() => void)[] = [];
  const cancel = () => { retained = false; };
  const listen = (target: EventTarget, type: string, listener: EventListener) => {
    target.addEventListener(type, listener, true);
    cleanups.push(() => target.removeEventListener(type, listener, true));
  };
  listen(doc, "focusin", (event) => {
    // Replacing or disabling the initiating control can leave BODY active.
    if (event.target !== trigger && event.target !== doc.body && event.target !== doc.documentElement) cancel();
  });
  for (const type of ["pointerdown", "mousedown", "touchstart", "keydown", "beforeinput", "input", "wheel"]) {
    listen(doc, type, cancel);
  }
  if (doc.defaultView) listen(doc.defaultView, "blur", (event) => {
    if (event.target === doc.defaultView) cancel();
  });
  return {
    restore(root) {
      const active = doc.activeElement;
      if (retained && root.isConnected && root.ownerDocument === doc
        && (active === trigger || active === doc.body || active === doc.documentElement)) {
        root.querySelector<HTMLElement>(".molbio-smsa-verify-btn")?.focus({ preventScroll: true });
      }
    },
    dispose() {
      retained = false;
      for (const cleanup of cleanups.splice(0)) cleanup();
    },
  };
}
