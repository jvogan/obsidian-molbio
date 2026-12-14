// The plugin build's html-entity-table.mjs (esbuild.config.mjs maps one to the
// other). The renderer already knows every HTML named reference, so it decodes
// them here and main.js carries no table. Keep the answers equal to the Node
// file's.
let host;

/** The text a reference stands for. `name` is the reference without "&": "amp;", or a legacy name without ";" as "amp". An unknown name gives undefined. */
export function htmlReference(name) {
  if (!/^[a-z][a-z0-9]*;?$/i.test(name)) return undefined;
  host ??= document.createElement("textarea");
  host.innerHTML = `&${name}`;
  const value = host.value;
  // A browser reads the legacy name at the front of an unknown one ("&para1;" is
  // "¶1;") and leaves the rest of the name behind. The table knows whole names only.
  return (name.endsWith(";") ? /[a-z0-9];$/i : /[a-z0-9]$/i).test(value) ? undefined : value;
}

/** The same for the names the plain-text view decodes (letters, marks, punctuation, spaces, amp, lt, gt). `name` has no ";". */
export function htmlTextEntity(name) {
  const value = htmlReference(`${name};`);
  return value !== undefined && (name === "lt" || name === "gt" || /^[\p{L}\p{M}\p{P}\p{Z}\p{Cf}\t\n]+$/u.test(value)) ? value : undefined;
}
