import { describeExportRefreshFailure } from "../notebook-export-errors";
import { setButtonDisabledReason, setInlineStatus } from "./ui-utils";

/** Render a persistent, redacted refresh failure into the export modal. */
export function renderExportRefreshFailureUi(
  statusEl: HTMLElement | null | undefined,
  previewEl: HTMLElement | null | undefined,
  writeButton: HTMLButtonElement | null | undefined,
  error: unknown,
): void {
  const copy = describeExportRefreshFailure(error);
  setInlineStatus(statusEl, copy.statusMessage, { error: true });
  setButtonDisabledReason(writeButton, true, copy.disabledReason, statusEl);
  previewEl?.empty();
  // No fix to show: hide the bordered box instead of leaving it empty under the warning.
  previewEl?.classList.toggle("is-empty", !copy.previewMessage);
  if (copy.previewMessage) previewEl?.createEl("p", {
    cls: "molbio-notebook-muted",
    text: copy.previewMessage,
  });
}
