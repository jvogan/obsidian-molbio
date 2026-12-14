type DeviceApp = { vault: { getName?: () => string; adapter?: unknown } };

function devicePreferenceKey(app: DeviceApp, name: string): string {
  const adapter = app.vault.adapter as { getBasePath?: () => string; basePath?: string } | undefined;
  const root = adapter?.getBasePath?.() ?? adapter?.basePath ?? app.vault.getName?.() ?? "vault";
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

export function writeExternalAlignerPreferences(app: DeviceApp, prefs: ReturnType<typeof readExternalAlignerPreferences>): void {
  for (const key of ["externalAlignerEnabled", "externalAlignerBinary", "externalAlignerType"] as const) {
    writeDevicePreference(app, key, typeof prefs[key] === "boolean" ? prefs[key] ? "1" : "0" : String(prefs[key]));
  }
}
