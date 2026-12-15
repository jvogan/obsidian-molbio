type DeviceApp = { vault: { getName?: () => string; adapter?: unknown } };

function desktopVaultPath(app: DeviceApp): string | undefined {
  const adapter = app.vault.adapter as { getBasePath?: () => string; basePath?: string } | undefined;
  return adapter?.getBasePath?.() ?? adapter?.basePath;
}

function devicePreferenceKey(app: DeviceApp, name: string): string {
  const root = desktopVaultPath(app) ?? app.vault.getName?.() ?? "vault";
  return `molbio-team-inventory:${encodeURIComponent(root)}:${name}`;
}

/** Private per-vault device state, never exported with settings. */
export function readDevicePreference(app: DeviceApp, name: string): string | null {
  try { return globalThis.localStorage?.getItem(devicePreferenceKey(app, name)) ?? null; }
  catch { return null; }
}

export function writeDevicePreference(app: DeviceApp, name: string, value: string): boolean {
  try {
    if (!globalThis.localStorage) return false;
    globalThis.localStorage.setItem(devicePreferenceKey(app, name), value);
    return true;
  } catch { return false; }
}

export function readExternalAlignerPreferences(app: DeviceApp): {
  externalAlignerEnabled: boolean; externalAlignerBinary: string; externalAlignerType: "muscle" | "clustalo";
} {
  return {
    externalAlignerEnabled: readDevicePreference(app, "externalAlignerEnabled") === "1",
    externalAlignerBinary: readDevicePreference(app, "externalAlignerBinary") ?? "",
    externalAlignerType: readDevicePreference(app, "externalAlignerType") === "muscle" ? "muscle" : "clustalo",
  };
}

export function writeExternalAlignerPreferences(app: DeviceApp, prefs: ReturnType<typeof readExternalAlignerPreferences>): boolean {
  // A partial storage failure must never pair permission with a different program.
  if (!writeDevicePreference(app, "externalAlignerEnabled", "0")) return false;
  if (!writeDevicePreference(app, "externalAlignerBinary", prefs.externalAlignerBinary)) return false;
  if (!writeDevicePreference(app, "externalAlignerType", prefs.externalAlignerType)) return false;
  return !prefs.externalAlignerEnabled || writeDevicePreference(app, "externalAlignerEnabled", "1");
}

/** Access decisions belong to one vault path on this installation. Never
 * fall back to a display name, which two unrelated vaults can share. */
export const BRIDGE_OFF = {
  httpBridgeEnabled: false,
  httpBridgeAllowWrites: false,
  httpBridgeAllowLocalModuleRuns: false,
  httpBridgeAllowNetwork: false,
};
export type BridgeAccess = typeof BRIDGE_OFF;

type BridgeApp = DeviceApp & Pick<import("obsidian").App, "loadLocalStorage" | "saveLocalStorage">;

function bridgeKey(app: DeviceApp): string | null {
  const root = desktopVaultPath(app);
  return root ? `molbio:bridge-access:${encodeURIComponent(root)}` : null;
}

function storedBridgeAccess(app: BridgeApp, key: string): BridgeAccess | null {
  try {
    const raw: unknown = app.loadLocalStorage(key);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ...BRIDGE_OFF };
    const grant = raw as Partial<Record<keyof BridgeAccess, unknown>>;
    if (grant.httpBridgeEnabled === true) {
      return {
        httpBridgeEnabled: true,
        httpBridgeAllowWrites: grant.httpBridgeAllowWrites === true,
        httpBridgeAllowLocalModuleRuns: grant.httpBridgeAllowLocalModuleRuns === true,
        httpBridgeAllowNetwork: grant.httpBridgeAllowNetwork === true,
      };
    }
  } catch { return null; }
  return { ...BRIDGE_OFF };
}

export function readBridgeAccess(app: BridgeApp): BridgeAccess {
  try {
    const key = bridgeKey(app);
    if (key) return storedBridgeAccess(app, key) ?? { ...BRIDGE_OFF };
  } catch { /* An unavailable vault path grants nothing. */ }
  return { ...BRIDGE_OFF };
}

const bridgeKeys = Object.keys(BRIDGE_OFF) as Array<keyof BridgeAccess>;
function matchesGrant(saved: BridgeAccess | null, grant: BridgeAccess): boolean {
  return !!saved && bridgeKeys.every(k => saved[k] === grant[k]);
}

function clearBridgeGrant(app: BridgeApp, key: string): boolean {
  // Some storage providers silently ignore removal but accept an empty replacement.
  for (const replacement of [null, {}]) {
    try { app.saveLocalStorage(key, replacement); }
    catch { /* A write may also report failure after persisting. Verify either way. */ }
    try {
      const remaining: unknown = app.loadLocalStorage(key);
      if (remaining == null || (typeof remaining === "object" && Object.keys(remaining).length === 0)) return true;
    } catch { /* Unreadable storage cannot confirm revocation. */ }
  }
  return false;
}

/** Replace the complete grant in one synchronous operation. This prevents a
 * queued vault save from re-enabling a permission the user just turned off. */
export function writeBridgeAccess(app: BridgeApp, grant: BridgeAccess): boolean {
  try {
    const key = bridgeKey(app);
    if (!key) return !grant.httpBridgeEnabled;
    if (!grant.httpBridgeEnabled) return clearBridgeGrant(app, key);
    const previous = storedBridgeAccess(app, key);
    if (!previous) return false;
    const next: BridgeAccess = {
      httpBridgeEnabled: true,
      httpBridgeAllowWrites: grant.httpBridgeAllowWrites === true,
      httpBridgeAllowLocalModuleRuns: grant.httpBridgeAllowLocalModuleRuns === true,
      httpBridgeAllowNetwork: grant.httpBridgeAllowNetwork === true,
    };
    let failed = false;
    try { app.saveLocalStorage(key, next); }
    catch { failed = true; }
    const saved = storedBridgeAccess(app, key);
    if (!failed && matchesGrant(saved, next)) return true;
    if (matchesGrant(saved, previous)) return false;
    // Roll back a failed expansion only if it actually landed. Never restore a revoked permission.
    if (previous.httpBridgeEnabled && matchesGrant(saved, next) && bridgeKeys.every(k => !previous[k] || next[k])) {
      try { app.saveLocalStorage(key, previous); }
      catch { /* Check the stored result before falling back to full removal. */ }
      if (matchesGrant(storedBridgeAccess(app, key), previous)) return false;
    }
    clearBridgeGrant(app, key);
    return false;
  } catch { return false; }
}
