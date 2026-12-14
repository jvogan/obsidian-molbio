/** Keeps hand-kept primer conversion unavailable. */
import type { App } from "obsidian";

/** Show the existing save refusal without importing the retained conversion UI. */
export function offerPrimerLibraryMigration(
  parent: HTMLElement, _app: App, _path: string, error: unknown, _onConverted?: () => void | Promise<void>,
): void {
  if (!(error && typeof error === "object" && "conversionAvailable" in error && error.conversionAvailable === true)) return;
  parent.setText(error instanceof Error ? error.message : "Convert the hand-kept records before saving.");
  parent.style.removeProperty("display");
}
