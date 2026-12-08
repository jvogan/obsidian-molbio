import * as obsidian from "obsidian";

/** True on macOS, where the Mod key is Cmd. False when the host does not report a platform. */
export function isMacOS(): boolean {
  return obsidian.Platform?.isMacOS === true;
}
