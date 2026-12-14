/** Remove Obsidian's detached transient tooltip singleton, if a DOM exists. */
export function clearObsidianTooltips(): void {
  if (typeof document === "undefined" || typeof document.querySelectorAll !== "function") return;
  document.querySelectorAll<HTMLElement>(".tooltip, .tooltip-arrow").forEach((el) => el.remove());
}
