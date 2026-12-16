/**
 * Host callbacks ignore returned promises. Start in the event's turn so
 * clipboard access and preventDefault still work. Observe both immediate
 * exceptions and later rejections, even when a window is already closing.
 */
export function observeAction<Args extends unknown[]>(
  action: (...args: Args) => void | Promise<unknown>,
  report: (error: unknown) => void,
): (...args: Args) => void {
  const failed = (error: unknown) => {
    try {
      report(error);
    } catch {
      // Formatting the rejection itself may have failed. Avoid coercing it again.
      console.error("[molbio] Could not show the action error");
    }
  };
  return (...args) => {
    try {
      const result = action(...args);
      if (result !== undefined) Promise.resolve(result).catch(failed);
    } catch (error) {
      failed(error);
    }
  };
}
