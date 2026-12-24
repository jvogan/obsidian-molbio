/** The line that repeats a button's disabled reason, by button: gone with the button. */
const LINES = new WeakMap<HTMLButtonElement, HTMLElement>();

/**
 * Writes a disabled button's reason beside it, for a person who sees only a grey button. The button itself carries
 * the same sentence for assistive technology, so the line is hidden from it. `setButtonDisabledReason` keeps it true.
 */
export function showDisabledReason(button: HTMLButtonElement, host: HTMLElement): void {
  LINES.set(button, host.createDiv({ cls: "molbio-disabled-reason-line", attr: { "aria-hidden": "true" } }));
  syncDisabledReasonLine(button);
}

/** Brings the button's line, if it has one, up to date with the button. */
export function syncDisabledReasonLine(button: HTMLButtonElement): void {
  const line = LINES.get(button);
  if (line) line.textContent = button.disabled ? button.getAttribute("data-disabled-reason") ?? "" : "";
}
