import { setIcon } from "obsidian";

/** A short pane starts with its bases visible. The same controls stay inline at full height. */
export function installCompactSequenceControls(toolbar: HTMLElement, ruler: HTMLElement, paneId: string): void {
  const toggle = toolbar.ownerDocument.createElement("button");
  toggle.className = "molbio-seq-controls-toggle";
  toggle.type = "button";
  toggle.textContent = "Sequence controls";
  setIcon(toggle.createSpan(), "chevron-down");
  toolbar.id = `${paneId}-toolbar`;
  ruler.id = `${paneId}-ruler`;
  toggle.setAttribute("aria-controls", `${toolbar.id} ${ruler.id}`);
  toggle.setAttribute("aria-expanded", "false");
  toolbar.before(toggle);

  toggle.addEventListener("click", () => {
    toggle.setAttribute("aria-expanded", String(toggle.getAttribute("aria-expanded") !== "true"));
  });
  for (const region of [toolbar, ruler]) {
    // Keep the focused control reachable if a resize folds the toolbar.
    region.addEventListener("focusin", () => toggle.setAttribute("aria-expanded", "true"));
    region.addEventListener("keydown", (event) => {
      if (event.key !== "Escape" || event.defaultPrevented || !toggle.offsetHeight) return;
      event.preventDefault();
      event.stopPropagation();
      toggle.setAttribute("aria-expanded", "false");
      toggle.focus();
    });
  }
}

/** Find and Go to remain reachable by keyboard when the controls are folded. */
export function focusWorkbenchSequenceInput(input: HTMLInputElement | null, options?: FocusOptions): void {
  if (!input) return;
  const toggle = input.closest(".molbio-molecular-workbench-linear-pane")
    ?.querySelector<HTMLButtonElement>(".molbio-seq-controls-toggle");
  if (toggle?.offsetHeight) toggle.setAttribute("aria-expanded", "true");
  input.focus(options);
}
