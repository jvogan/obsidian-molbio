// Keep this in the addon: its Node CLI loads .mjs directly, while the plugin
// already bundles addon modules (including note-reference-fields.mjs).
export const NOTE_REFERENCE_ADVICE = Object.freeze({
  migrate: "Run “Update note references to links” to keep it after a move.",
  aliased: "Repair by hand; the migration skips aliased values.",
  skippedKey: "Repair by hand; the migration skips this property.",
});
