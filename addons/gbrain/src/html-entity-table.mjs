// How the privacy gate reads an HTML named character reference. Node (mcp-server,
// scripts, tests, standalone gbrain copies) looks the name up in the WHATWG table
// below. The plugin build swaps in html-entity-table.dom.mjs, which asks the
// renderer instead, so main.js does not carry 2,231 names. Both files export the
// same two functions and must give the same answer for every name.
// WHATWG HTML named character references, via Python's stdlib html.entities.html5
// (PSF license). Keep the data local: projections also run as standalone copies.
import htmlCharacterReferences from "./html-character-references.json" with { type: "json" };
import { textEntities } from "./html-text-entities.mjs";

/** The text a reference stands for. `name` is the reference without "&": "amp;", or a legacy name without ";" as "amp". An unknown name gives undefined. */
export function htmlReference(name) {
  return Object.hasOwn(htmlCharacterReferences, name) ? htmlCharacterReferences[name] : undefined;
}

/** The same for the names the plain-text view decodes (letters, marks, punctuation, spaces, amp, lt, gt). `name` has no ";". */
export function htmlTextEntity(name) {
  return Object.hasOwn(textEntities, name) ? textEntities[name] : undefined;
}
