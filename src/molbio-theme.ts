/**
 * The palette class on `<body>` (Monotone, Fresh Tech or none).
 *
 * Free of Obsidian imports so a test can run it. The Sequence canvases paint
 * with the palette's ink and keep it until they repaint. When a person changes
 * the palette (Settings, import, reset), pass the workspace: a change then fires
 * `MOLBIO_PALETTE_CHANGE_EVENT` once, and only the Sequence views listen to it.
 * Obsidian's own `css-change` stays for its theme and snippets. Load and unload
 * pass no workspace.
 */

export const MOLBIO_PALETTE_CHANGE_EVENT = "molbio:palette-change";

const PALETTE_CLASSES = ["molbio-theme-mono", "molbio-theme-freshtech"] as const;

export function applyMolbioTheme(theme: string, workspace?: { trigger(name: string): void }): void {
  const body = document.body;
  const before = PALETTE_CLASSES.map((name) => body.classList.contains(name));
  body.classList.remove(...PALETTE_CLASSES);
  if (theme === "monotone") body.classList.add("molbio-theme-mono");
  if (theme === "freshtech") body.classList.add("molbio-theme-freshtech");
  const changed = PALETTE_CLASSES.some((name, i) => body.classList.contains(name) !== before[i]);
  if (changed) workspace?.trigger(MOLBIO_PALETTE_CHANGE_EVENT);
}
