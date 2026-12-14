/**
 * excalidraw-plugin-bridge.ts — Defensive bridge to the Obsidian-Excalidraw
 * community plugin (https://github.com/zsviczian/obsidian-excalidraw-plugin).
 *
 * The emitter writes a valid drawing whether or not the plugin is installed.
 * This bridge checks for a loaded plugin at runtime and opens the new file in
 * its dedicated view when available. Otherwise it offers an installation link.
 *
 * The plugin is optional. Guard reflective reads of its registry entry because
 * the API can change across versions or throw while the plugin loads.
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
