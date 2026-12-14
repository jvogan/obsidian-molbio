/**
 * excalidraw-export-safe.ts — safe writer for Excalidraw scene exports.
 *
 * Used by main.ts's `excalidraw-export-*-graph` commands in place of an
 * unguarded `vault.modify` + `vault.adapter.write` pair, to avoid two
 * data-integrity problems:
 *
 *   A bare `vault.modify(existing, body)` on re-export would silently
 *     obliterate any manual edits the user made to the previously-exported
 *     scene (annotations, layout tweaks, additional elements). Instead this
 *     writer stamps `last-export-at: <ms>` into the scene's frontmatter; on
 *     re-export, it compares the stored stamp to `file.stat.mtime` and
 *     prompts the user before overwriting if the file was modified after
 *     the prior export.
 *
 *   Falling back to `vault.adapter.write(path, body)` when the target path
 *     exists but doesn't resolve to a TFile (folder collision or pre-cache
 *     race) would bypass Obsidian's vault event layer, so subscribers
 *     (plasmid index, conflicts index, vault-facts cache, molbio-graph-index,
 *     http-bridge cache invalidator) would stay STALE until the next
 *     refresh. This writer routes ALL writes through `vault.create` /
 *     `vault.modify` (so events fire) and refuses the export with a Notice
 *     when the path conflicts with a non-TFile entry (folder), telling the
 *     user to fix the collision.
 *
 * The user-facing prompt is `ExcalidrawOverwriteConfirmModal`, a small
 * Modal subclass exported from main.ts. This module accepts an injected
 * confirm function so the helper stays pure (no Obsidian Modal coupling)
 * and is testable without the Obsidian shim machinery.
 */

import type { App, TFile } from "obsidian";
import { assertNonInventoryOutputTarget } from "../inventory-stock-constraints";
import { atomicProcessVaultText } from "./source-frontmatter";

/**
 * Slack (in ms) added to `last-export-at` before comparing to
 * `file.stat.mtime` to decide "did the user edit this scene since the
 * last export?". Obsidian's own writes can advance mtime by a few ms past
 * the stamp's wall clock; 5 seconds absorbs that without missing real
 * edits (which typically advance mtime by minutes-to-hours past the
 * prior export).
 */
export const EXCALIDRAW_EXPORT_MTIME_SLACK_MS = 5_000;

/**
 * Shape of the prompt fn injected by callers. Returns a Promise<boolean>:
 * `true` to overwrite, `false` to cancel. Implementations in the live
 * plugin spawn `ExcalidrawOverwriteConfirmModal`; tests inject a stub.
 */
export type ConfirmOverwriteFn = (file: TFile, lastExportAt: number) => Promise<boolean>;

/**
 * Notice surface injected so the pure module doesn't take a hard
 * dependency on `notify`. Live callers pass `notify.warn` directly.
 */
export type WarnFn = (msg: string) => void;

/**
 * Read the `last-export-at` frontmatter from a previously-exported
 * Excalidraw scene. Returns `null` when the field is missing, malformed,
 * or the metadataCache hasn't populated yet (a fresh file). Callers
 * interpret `null` as "no prior stamp, free to overwrite" — the overwrite
 * protection is opt-in, so files exported by earlier versions still
 * overwrite silently on their first round-trip (that write then stamps the
 * field, so the NEXT round-trip is protected).
 */
export function readExcalidrawLastExportAt(app: App, file: TFile): number | null {
  try {
    const cache = app.metadataCache.getFileCache(file);
    const raw = cache?.frontmatter?.["last-export-at"];
    if (typeof raw === "number" && Number.isFinite(raw)) return raw;
    if (typeof raw === "string") {
      const parsed = Number(raw);
      if (Number.isFinite(parsed)) return parsed;
    }
  } catch {
    // metadataCache shape may vary across Obsidian versions; be defensive.
  }
  return null;
}

/**
 * Write an Excalidraw scene to `path`, prompting the user when the
 * existing file was modified outside this exporter since the last export.
 *
 * `buildBody(lastExportAt)` is a factory rather than a precomputed string
 * so the helper can stamp the *actual* write timestamp (post-confirm) into
 * the body — not the moment we built the scene.
 *
 * `confirmOverwrite` is invoked only when we detect a user edit since the
 * prior export. Live callers spawn `ExcalidrawOverwriteConfirmModal`; the
 * helper has no knowledge of the modal's shape.
 *
 * Returns the TFile that was written (so the caller can open it in
 * Excalidraw), or `null` when the user cancelled the overwrite prompt OR
 * when the path conflicts with a non-TFile entry (in which case `warn`
 * has already been called with a user-readable message).
 */
export async function writeExcalidrawSceneSafely(
  app: App,
  path: string,
  buildBody: (lastExportAt: number) => string,
  confirmOverwrite: ConfirmOverwriteFn,
  warn: WarnFn,
): Promise<TFile | null> {
  const exists = await app.vault.adapter.exists(path);
  if (!exists) {
    // Fresh export — stamp the body and create.
    const body = buildBody(Date.now());
    const created = await app.vault.create(path, body);
    return isTFile(created) ? (created as TFile) : null;
  }

  const existing = app.vault.getAbstractFileByPath(path);
  if (!isTFile(existing)) {
    // refuse the write rather than falling back to
    // `vault.adapter.write` (which bypasses vault events and leaves
    // downstream indexes stale). The user can rename the conflicting
    // entry and re-run the command.
    warn(
      `Cannot export to ${path}: a folder or unresolved entry already occupies that path. `
        + "Rename or move the conflicting entry, then re-run the export.",
    );
    return null;
  }

  // compare the existing file's prior `last-export-at` stamp to
  // its current mtime. If mtime is significantly newer, the user edited
  // the scene since the prior export and we must prompt before clobbering.
  const lastExportAt = readExcalidrawLastExportAt(app, existing as TFile);
  const userEditedSinceLastExport =
    lastExportAt !== null
    && (existing as TFile).stat.mtime > lastExportAt + EXCALIDRAW_EXPORT_MTIME_SLACK_MS;

  if (userEditedSinceLastExport) {
    const confirmed = await confirmOverwrite(existing as TFile, lastExportAt as number);
    if (!confirmed) {
      // User cancelled — leave the file as-is, no Notice spam.
      return null;
    }
  }

  const body = buildBody(Date.now());
  await atomicProcessVaultText(app, existing as TFile, (source) => {
    assertNonInventoryOutputTarget(app.vault, path, source);
    return body;
  });
  return existing as TFile;
}

/**
 * Format a millisecond duration as a short human-readable string for use
 * inside the overwrite-confirm copy ("2m", "3h", "5d", "just now"). Pure;
 * no I/O.
 */
export function formatDurationCompact(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "just now";
  const sec = Math.round(ms / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.round(sec / 60);
  if (min < 60) return `${min}m`;
  const hr = Math.round(min / 60);
  if (hr < 24) return `${hr}h`;
  const day = Math.round(hr / 24);
  return `${day}d`;
}

/**
 * Local duck-type check for TFile. Imports from "obsidian" are runtime
 * objects but the helper accepts injected mocks in tests, so we can't
 * `instanceof TFile`. The shape check covers the only fields the helper
 * actually relies on (`path` string, `stat.mtime` number).
 */
function isTFile(value: unknown): value is TFile {
  if (!value || typeof value !== "object") return false;
  const v = value as { path?: unknown; stat?: { mtime?: unknown } };
  return typeof v.path === "string"
    && v.stat != null
    && typeof v.stat === "object"
    && typeof v.stat.mtime === "number";
}
