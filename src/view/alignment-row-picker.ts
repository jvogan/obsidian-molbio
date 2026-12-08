import { dnaIupacBaseMask } from "../plasmid/iupac-match";
import { nextMsaSuggestionIndex } from "./msa-source-options";

/** Offer to move sequence-like search text to the manual field for normal validation. */
export function alignmentSearchDna(query: string): string | null {
  const letters = query.replace(/\s/g, "");
  if (letters.length < 20) return null;
  if (/^[A-Za-z]+$/.test(letters)) {
    const bases = letters.toUpperCase();
    if ([...bases].every((base) => base === "U" || dnaIupacBaseMask(base) !== null)) return bases;
  }
  // A copied sequence can include column numbers or stray characters. Keep
  // the text intact so the manual field can show what needs fixing.
  const baseCount = letters.match(/[ACGTN]/gi)?.length ?? 0;
  return baseCount >= 20 && baseCount > letters.length / 2 ? query : null;
}

/** The search field and its overlay for one MSA row. */
export function createAlignmentSearch(
  autocompleteWrap: HTMLElement,
  suggestionsId: string,
  recoveryId: string,
  label: string,
  open: () => void,
) {
  const plasmidInput = autocompleteWrap.createEl("input", {
    type: "text",
    cls: "molbio-msa-plasmid-input",
    placeholder: "Search plasmids…",
  });
  plasmidInput.setAttribute("aria-label", `${label} plasmid search`);
  plasmidInput.setAttribute("role", "combobox");
  plasmidInput.setAttribute("aria-autocomplete", "list");
  plasmidInput.setAttribute("aria-controls", `${suggestionsId} ${recoveryId}`);
  plasmidInput.setAttribute("aria-expanded", "false");
  // The list and the recovery panel overlay the form under the field; nothing below them moves.
  const popEl = autocompleteWrap.createDiv({ cls: "molbio-msa-source-pop" });
  const suggestionsEl = popEl.createDiv({ cls: "molbio-msa-suggestions" });
  suggestionsEl.id = suggestionsId;
  suggestionsEl.setAttribute("role", "listbox");
  suggestionsEl.setAttribute("aria-label", `${label} ready vault plasmids`);
  suggestionsEl.hide();

  const recoveryEl = popEl.createDiv({
    cls: "molbio-msa-source-recovery",
    attr: {
      id: recoveryId,
      "aria-label": `${label} vault records that need sequence`,
    },
  });
  recoveryEl.hide();

  plasmidInput.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") {
      const first = suggestionsEl.style.display !== "none" ? suggestionItems(suggestionsEl)[0] : undefined;
      // A record that matched but needs bases comes first: Enter never takes the pasted bases over it.
      const pasteOverRecord = first?.dataset.paste === "true" && recoveryEl.style.display !== "none";
      if (first && !pasteOverRecord) {
        ev.preventDefault();
        ev.stopPropagation();
        first.click();
      }
      return;
    }
    if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
      open();
      const options = suggestionItems(suggestionsEl);
      const next = nextMsaSuggestionIndex(-1, options.length, ev.key);
      if (next !== null) {
        ev.preventDefault();
        ev.stopPropagation();
        focusSuggestion(suggestionsEl, plasmidInput, next);
      }
    }
  });

  return { plasmidInput, suggestionsEl, recoveryEl };
}

export function suggestionItems(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>('.molbio-msa-suggestion-item[role="option"]:not([aria-disabled="true"])'));
}

export function focusSuggestion(
  container: HTMLElement,
  input: HTMLInputElement,
  index: number,
): void {
  const options = suggestionItems(container);
  const option = options[index];
  if (!option) return;
  for (const candidate of options) {
    candidate.setAttribute("tabindex", "-1");
    candidate.removeClass("is-keyboard-active");
  }
  option.setAttribute("tabindex", "0");
  option.addClass("is-keyboard-active");
  input.setAttribute("aria-activedescendant", option.id);
  option.focus();
  option.scrollIntoView?.({ block: "nearest", behavior: "auto" });
}

export function bindAlignmentOption(
  item: HTMLElement, container: HTMLElement, input: HTMLInputElement, pick: (returnFocus: boolean) => void,
): void {
  item.addEventListener("click", () => pick(false));
  item.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter" || ev.key === " ") {
      ev.preventDefault();
      ev.stopPropagation();
      pick(true);
      return;
    }
    if (ev.key === "ArrowDown" || ev.key === "ArrowUp" || ev.key === "Home" || ev.key === "End") {
      ev.preventDefault();
      ev.stopPropagation();
      const options = suggestionItems(container);
      const currentIndex = options.indexOf(item);
      const next = nextMsaSuggestionIndex(currentIndex, options.length, ev.key);
      if (next !== null) focusSuggestion(container, input, next);
    }
  });
}

export function renderPastedAlignmentOption(
  container: HTMLElement, input: HTMLInputElement, pick: () => void,
): void {
  const item = container.createDiv({ cls: "molbio-msa-suggestion-item", text: "Use as pasted sequence", attr: {
    id: `${container.id}-paste`, role: "option", tabindex: "-1", "aria-selected": "false", "data-paste": "true",
  } });
  bindAlignmentOption(item, container, input, pick);
}
