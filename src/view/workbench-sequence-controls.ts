import { setIcon, type App, type Scope } from "obsidian";
import { isMacOS } from "../util/platform";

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

/** Text fields and dialogs inside the view keep Mod+F to themselves; a slider or a checkbox does not. */
const KEEPS_FIND_KEY = "input:is(:not([type]), [type='text'], [type='search'], [type='number'], [type='url'], [type='email'], [type='tel'], [type='password'], "
  + "[type='date'], [type='time'], [type='datetime-local'], [type='month'], [type='week']), "
  + "textarea, select, [contenteditable]:not([contenteditable='false']), [role='textbox'], [role='combobox'], [role='dialog'], [role='alertdialog']";

/**
 * Mod+F for the whole Workbench view, so Find opens from a tab, a button or an
 * empty focus as it does from the bases. Obsidian asks a view's scope only while
 * that view is the active one and no dialog is open. The handler names no key,
 * because a named one would keep the press from the app's own hotkeys even when
 * it is left alone here.
 */
export function createSequenceFindScope(
  app: App,
  view: HTMLElement,
  findInput: () => HTMLInputElement | null,
  onFocused: () => void,
): Scope | null {
  if (typeof app.scope?.register !== "function") return null;
  const scope = new (app.scope.constructor as new (parent: Scope) => Scope)(app.scope);
  scope.register(null, null, (event, { modifiers, key }) => {
    if (event.isComposing || key?.toLowerCase() !== "f" || modifiers !== (isMacOS() ? "Meta" : "Ctrl")) return;
    const doc = view.ownerDocument;
    const active = doc.activeElement;
    const input = findInput();
    // In Find itself a second press selects the query again.
    if (active && active !== doc.body && active !== input && (!view.contains(active) || active.closest(KEEPS_FIND_KEY))) return;
    focusWorkbenchSequenceInput(input);
    if (!input || doc.activeElement !== input) return;
    onFocused();
    input.select();
    return false;
  });
  return scope;
}

/**
 * The cut details control shares one toolbar line with the Find status. A long custom enzyme
 * name or a long status does not fit there: the control then takes its own row, and neither is
 * cut. Run when the control is shown or hidden and when the status changes; it reads the two
 * texts, never a width, so the row it chooses cannot change the choice.
 */
export function syncCutControlRow(within: Element): void {
  const toolbar = within.closest(".molbio-molecular-workbench-linear-toolbar");
  const host = toolbar?.querySelector<HTMLElement>(".molbio-molecular-workbench-sequence-restriction-readout-host");
  if (!toolbar || !host) return;
  const name = host.querySelector<HTMLElement>(".molbio-molecular-workbench-sequence-restriction-readout")?.dataset.enzyme ?? "";
  const status = toolbar.querySelector(".molbio-seq-search-count")?.textContent ?? "";
  host.classList.toggle("has-own-row", !host.hidden && (name.length > 20 || status.length > 56));
}
