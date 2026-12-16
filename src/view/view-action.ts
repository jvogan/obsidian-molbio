import { observeAction } from "./observe-action";
import { notify } from "../util/notify";
import { safeErrorMessage } from "../util/safe-error";

/** Terminal error handler for host events. A closing host may no longer be able to show a Notice. */
export function reportViewFailure(action: string, error: unknown): void {
  let message = "Unexpected error";
  try {
    message = safeErrorMessage(error);
    notify.error(action, message);
  } catch {
    console.error(`[molbio] ${action} failed`, message);
  }
}

export function viewAction<Args extends unknown[]>(
  label: string,
  action: (...args: Args) => void | Promise<unknown>,
): (...args: Args) => void {
  return observeAction(action, error => reportViewFailure(label, error));
}
