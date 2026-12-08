/**
 * excalidraw-plugin-bridge.ts — Defensive bridge to the Obsidian-Excalidraw
 * community plugin (https://github.com/zsviczian/obsidian-excalidraw-plugin).
 *
 * Wave scope:
 *   - Detect whether the Excalidraw plugin is installed AND loaded so the
 *     four `excalidraw_emit_*` operations can decide whether to open the
 *     freshly-written `.excalidraw.md` in the dedicated Excalidraw view or
 *     simply leave it on disk for the user to open later.
 *   - Render an inline install nudge (Notice + URL) when the plugin is
 *     missing — the emitter still produces a valid file either way; the
 *     plugin only changes how it renders.
 *
 * Hard constraints honoured:
 *   - Pure Obsidian app dependency. No `obsidian-excalidraw-plugin` import.
 *     The plugin may not be installed at runtime, and we ship without it.
 *   - All access is reflective via `app.plugins.plugins["obsidian-excalidraw-plugin"]`
 *     and chained optional access (`?.`). Any property could be missing,
 *     reshape across versions, or throw at call-time; the bridge swallows
 *     everything and returns the safest fallback.
 *
 * Scope is intentionally tiny — the scene engine
 * (`src/notebook-excalidraw.ts`) is the load-bearing piece; this bridge is
 * a thin "is the plugin here?" + "open the file we just wrote" surface.
 */

import { App, TFile } from "obsidian";
import { notify } from "./util/notify";

/** Obsidian community-plugin id used by the plugin manifest. */
export const EXCALIDRAW_PLUGIN_ID = "obsidian-excalidraw-plugin";

/**
 * True when the Excalidraw plugin is enabled in Obsidian. False when the
 * plugin is not installed or has been disabled by the user. Cheap; safe to
 * call from hot paths (no async, no I/O). Re-reads the plugin map on each
 * call so a plugin that loads after our plugin will be detected on the
 * next call.
 */
export function isExcalidrawInstalled(app: App): boolean {
  try {
    const plugins = (app as unknown as AppWithPlugins).plugins?.plugins;
    if (!plugins || typeof plugins !== "object") return false;
    return EXCALIDRAW_PLUGIN_ID in plugins && plugins[EXCALIDRAW_PLUGIN_ID] != null;
  } catch {
    return false;
  }
}

/**
 * Open a freshly-emitted Excalidraw file. When the plugin is installed,
 * Obsidian routes `.excalidraw.md` files through the dedicated Excalidraw
 * view automatically; when missing, this surfaces an actionable Notice
 * pointing the user at the install link. Always resolves — never throws to
 * the caller. The emitter operation has already finished its write by the
 * time this runs, so a missing plugin doesn't lose the user any work.
 */
export async function openInExcalidraw(
  app: App,
  file: TFile,
): Promise<void> {
  if (!isExcalidrawInstalled(app)) {
    notify.warn(
      "Excalidraw isn't installed. Install it from Community plugins to open the scene.",
    );
    return;
  }
  try {
    await app.workspace.getLeaf(false).openFile(file);
  } catch (err) {
    // Fall back to a Notice rather than throwing — the file is on disk and
    // the user can still open it manually.
    notify.error("Open Excalidraw file", err);
  }
}

interface AppWithPlugins {
  plugins?: {
    plugins?: Record<string, unknown>;
    enabledPlugins?: { has?: (id: string) => boolean };
  };
}
