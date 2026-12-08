/**
 * Advance the first-run welcome gate by one polling tick.
 *
 * Obsidian can display a vault-trust or other host-owned modal while plugins
 * finish loading.  Requiring consecutive clear checks prevents MolBio from
 * opening an actionable welcome surface above that trust decision.
 */
export function nextStartupWelcomeGateTick(
  consecutiveClearChecks: number,
  hasBlockingModal: boolean,
  requiredClearChecks = 2,
): { consecutiveClearChecks: number; ready: boolean } {
  const required = Number.isSafeInteger(requiredClearChecks) && requiredClearChecks > 0
    ? requiredClearChecks
    : 2;
  if (hasBlockingModal) {
    return { consecutiveClearChecks: 0, ready: false };
  }
  const next = Math.max(0, consecutiveClearChecks) + 1;
  return { consecutiveClearChecks: next, ready: next >= required };
}
