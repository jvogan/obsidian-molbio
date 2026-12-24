/** Remove Obsidian's detached transient tooltip singleton, if a DOM exists. */
export function clearObsidianTooltips(doc: Document | undefined = typeof document === "undefined" ? undefined : document): void {
  if (!doc || typeof doc.querySelectorAll !== "function") return;
  doc.querySelectorAll<HTMLElement>(".tooltip, .tooltip-arrow").forEach((el) => el.remove());
}
