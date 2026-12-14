/**
 * shortcuts-registry.ts — Pure data layer for the live keyboard-shortcuts
 * cheatsheet.
 *
 * The cheatsheet ("MolBio: Help: Keyboard shortcuts and commands") reads from
 * `app.commands.commands` and `app.hotkeyManager` at render time, so it always
 * matches the actual command and hotkey registry. The data shape is plain
 * POJOs so tests can synthesise a fake registry without an Obsidian-aware
 * harness.
 *
 * Design decisions:
 *   1. Grouping uses the command-name prefix ("Library: Open plasmid
 *      library" → "Library"). Commands without a prefix fall under
 *      "Other".
 *   2. Each command's effective hotkeys are computed as
 *      `customKeys[id] ?? command.hotkeys ?? []` so user overrides via
 *      Settings → Hotkeys are reflected without the cheatsheet writer
 *      having to know about them.
 *   3. No-chord commands are hidden by default (the cheatsheet's
 *      primary value is chord reference). A `showAllCommands` flag
 *      surfaces them when the user wants the full inventory.
 *   4. A command with several bound chords gets ONE row that lists every
 *      chord (`chords`), so no command appears twice in the same list.
 *   5. MolBio declares no default hotkeys, so every chord shown here is
 *      one the user assigned in Settings → Hotkeys. Retired commands
 *      (src/retired-commands.ts) are left out of the category lists but
 *      still appear under "Your hotkeys" when the user has bound one.
 */

import { isRetiredCommandId } from "../retired-commands";

// ────────────────────────────────────────────────────────────────────────────
// Types (mirroring Obsidian's `app.commands.commands` and `hotkeyManager`)
// ────────────────────────────────────────────────────────────────────────────

/** Obsidian's `Hotkey` shape. Modifiers use the platform-neutral "Mod"
 * token — the renderer is responsible for turning that into ⌘ on macOS
 * or Ctrl elsewhere. */
export interface LiveHotkey {
  modifiers: string[];
  key: string;
}

/** Subset of Obsidian's `Command` shape we care about. The `name`
 * carries the human-facing label; `hotkeys` is the plugin-side default
 * (overridable via `customKeys`). */
export interface LiveCommand {
  id: string;
  name: string;
  hotkeys?: LiveHotkey[];
}

/** Inputs for the live group builder. All fields are POJOs so tests can
 * pass synthetic data. */
export interface BuildOptions {
  /** The Obsidian commands registry (`app.commands.commands`). Keys
   * are full ids like `"molbio:open-plasmid-panel"`. */
  commands: Record<string, LiveCommand>;
  /** Per-command chord overrides from `app.hotkeyManager.customKeys`.
   * When present for a given id, this replaces the command's default
   * `hotkeys` array. */
  customKeys?: Record<string, LiveHotkey[]>;
  /** Plugin id whose commands to surface (defaults to `"molbio"`).
   * Other plugins' commands are filtered out so the cheatsheet stays
   * scoped to MolBio. */
  pluginPrefix?: string;
  /** When false (default), commands without an effective chord are
   * omitted entirely. When true, every command renders — chord-less
   * rows get a placeholder dash. */
  showAllCommands?: boolean;
}

/** A single row in the rendered cheatsheet. Mirrors `ShortcutRow` in
 * `shortcuts-modal.ts` so the modal can consume these without a
 * conversion layer. */
export interface BuiltShortcutRow {
  /** Every chord bound to the command, e.g. `["Mod+Shift+P"]`. Empty
   * when the command has no chord (showAllCommands=true). */
  chords: string[];
  /** `chords` joined with ", " — the flat form used for search. */
  keys: string;
  /** Human-facing label — the command's `.name` from the registry. */
  description: string;
  /** Short-form command id (no plugin prefix). Used by the rebind
   * deep-link button. */
  commandId: string;
  /** Full command name carried alongside `commandId` so the rebind
   * button can pre-fill Obsidian's Hotkeys search. */
  commandName: string;
  /** `true` when this row has no effective chord (showAllCommands path). */
  noChord?: boolean;
}

/** A grouped block of rows ready for the modal renderer. */
export interface BuiltShortcutGroup {
  title: string;
  shortcuts: BuiltShortcutRow[];
}

// ────────────────────────────────────────────────────────────────────────────
// Category ordering
// ────────────────────────────────────────────────────────────────────────────

/**
 * Canonical category sequence — matches the command areas from main.ts.
 * Unknown categories sort alphabetically after the canonical ones.
 */
export const CATEGORY_ORDER = [
  "Open",
  "New",
  "Import",
  "Export",
  "Library",
  "Sequence",
  "Cloning",
  "Digest",
  "Analyze",
  "Visualize",
  "Notebook",
  "Team inventory",
  "Team memory",
  "Maintenance",
  "Settings",
  "Help",
] as const;

// ────────────────────────────────────────────────────────────────────────────
// Helpers
// ────────────────────────────────────────────────────────────────────────────

/**
 * Format a hotkey into the platform-neutral `Mod+Shift+P`-style string
 * the renderer's `renderKbdChord` helper already understands. Modifiers
 * appear before the key. Order of modifiers is preserved from the
 * registry (Obsidian stores them in a stable order), so two
 * registrations of the same chord serialize identically.
 */
export function formatChord(hotkey: LiveHotkey): string {
  // Tolerate undefined modifiers so a change in Obsidian's hotkey shape cannot
  // throw inside the builder.
  const mods = Array.isArray(hotkey.modifiers) ? hotkey.modifiers : [];
  const parts = [...mods, hotkey.key].filter((p) => p && p.length > 0);
  return parts.join("+");
}

/**
 * Strip the Obsidian-injected `"MolBio: "` palette prefix from a
 * command name. Obsidian prepends this prefix to every plugin
 * command's display name at registration time (so the palette can
 * group commands by source), but addCommand call sites in main.ts
 * pass the unprefixed `"Category: Title"` form. We strip the prefix
 * before deriving category so commands don't all bucket under
 * "MolBio" at runtime.
 *
 * Exported for tests so the prefix-handling contract is explicit.
 */
export function stripPluginPrefix(name: string): string {
  return name.replace(/^MolBio:\s*/, "");
}

/**
 * Derive a category from a command name. MolBio addCommand call sites follow
 * a `Category: Title` convention. At runtime, Obsidian adds a leading
 * "MolBio: " prefix to the stored `name`, so that prefix is stripped first and
 * the name is split on the next colon.
 *
 * Returns "Other" when no inner colon is present (a small number of commands
 * do not follow the convention, e.g. `molbio:open-plasmid-panel` whose name is
 * just "Open plasmid panel").
 */
export function deriveCategory(name: string): string {
  const stripped = stripPluginPrefix(name);
  const idx = stripped.indexOf(":");
  if (idx <= 0) return "Other";
  return stripped.slice(0, idx).trim();
}

/**
 * Derive the human-facing display name for a row. The full live
 * command name reads "MolBio: Library: Plasmid library" — verbose
 * for an in-modal row where the section already says "Library". This
 * helper strips both the plugin prefix and (optionally) the category
 * prefix so each row says just what's unique to it.
 *
 * @param name          The full live command name.
 * @param category      The derived category (so we can strip it).
 * @param includeCategory When true, keep `Category: Title`; useful for
 *                      Plugin-hotkeys rows that aren't under a category
 *                      header.
 */
export function deriveDisplayName(
  name: string,
  category: string,
  includeCategory: boolean,
): string {
  const stripped = stripPluginPrefix(name);
  if (includeCategory) return stripped;
  if (category === "Other") return stripped;
  const escaped = category.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`^${escaped}:\\s*`);
  return stripped.replace(re, "");
}

/**
 * Stable-sort helper: canonical categories first (in CATEGORY_ORDER),
 * everything else alphabetically. Exposed for tests so the ordering is
 * easy to assert against without re-implementing the rule.
 */
export function orderCategories(categories: string[]): string[] {
  const canon = new Set<string>(CATEGORY_ORDER);
  const known = CATEGORY_ORDER.filter((c) => categories.includes(c));
  const unknown = categories
    .filter((c) => !canon.has(c))
    .sort((a, b) => a.localeCompare(b));
  return [...known, ...unknown];
}

/**
 * Resolve the effective hotkey list for a command. Custom overrides
 * (from `app.hotkeyManager.customKeys[commandId]`) take precedence over
 * the plugin-registered default. An override of `[]` is treated as a
 * deliberate unbind — the command will be omitted from the chord
 * sections (no-chord behaviour governed by `showAllCommands`).
 *
 * Returns `undefined` when neither a custom override nor a default is
 * present (semantically equivalent to no chord).
 */
export function resolveEffectiveHotkeys(
  command: LiveCommand,
  customKeys: Record<string, LiveHotkey[]> | undefined,
): LiveHotkey[] {
  const override = customKeys?.[command.id];
  if (Array.isArray(override)) return override;
  return Array.isArray(command.hotkeys) ? command.hotkeys : [];
}

// ────────────────────────────────────────────────────────────────────────────
// Builder
// ────────────────────────────────────────────────────────────────────────────

/**
 * Build the live `BuiltShortcutGroup[]` from the runtime command
 * registry. The output is consumed by `shortcuts-modal.ts` and merged
 * with the static DOM-interaction groups (Map navigation, Feature
 * selection, etc.) that have no addCommand backing.
 *
 * Behavioural contract:
 *   - Only commands whose id starts with `${pluginPrefix}:` are
 *     surfaced; everything else is filtered out so the cheatsheet
 *     remains MolBio-scoped. Retired commands are left out.
 *   - Each command gets one row; a command with several chords lists
 *     them all in `chords`.
 *   - When `showAllCommands === false` (default), chord-less commands
 *     are dropped. When `true`, they appear with `keys: ""` /
 *     `noChord: true` so the renderer can present them with a dash or
 *     similar placeholder.
 *   - Groups are sorted via `orderCategories` (canonical first,
 *     unknown alphabetic). Within each group, chord rows come first
 *     (alphabetic by name), then no-chord rows (also alphabetic).
 */
export function buildLiveShortcutGroups(opts: BuildOptions): BuiltShortcutGroup[] {
  const prefix = opts.pluginPrefix ?? "molbio";
  const fullPrefix = `${prefix}:`;
  const showAll = opts.showAllCommands === true;

  // Filter to the plugin's commands and bucket by category.
  const byCategory = new Map<string, BuiltShortcutRow[]>();

  for (const id of Object.keys(opts.commands)) {
    if (!id.startsWith(fullPrefix)) continue;
    const command = opts.commands[id];
    if (!command || typeof command.name !== "string") continue;

    const shortId = id.slice(fullPrefix.length);
    if (isRetiredCommandId(shortId)) continue;
    const category = deriveCategory(command.name);
    const chords = resolveEffectiveHotkeys(command, opts.customKeys).map(formatChord);
    if (chords.length === 0 && !showAll) continue;

    const bucket = byCategory.get(category) ?? [];

    // Per-category sections already use the category as their header,
    // so the row's description should NOT redundantly carry the
    // `Category: …` prefix. `deriveDisplayName(..., false)` strips it.
    const display = deriveDisplayName(command.name, category, false);

    bucket.push({
      chords,
      keys: chords.join(", "),
      description: display,
      commandId: shortId,
      commandName: command.name,
      ...(chords.length === 0 ? { noChord: true } : {}),
    });

    byCategory.set(category, bucket);
  }

  // Sort + emit
  const groups: BuiltShortcutGroup[] = [];
  const sortedCategories = orderCategories([...byCategory.keys()]);

  for (const category of sortedCategories) {
    const rows = byCategory.get(category) ?? [];
    if (rows.length === 0) continue;
    // Stable ordering: chord rows first (by name), no-chord rows after.
    rows.sort((a, b) => {
      // Chord rows precede no-chord rows.
      if (!!a.noChord !== !!b.noChord) return a.noChord ? 1 : -1;
      return a.description.localeCompare(b.description);
    });
    groups.push({ title: category, shortcuts: rows });
  }

  return groups;
}

/**
 * Convenience helper: extract the subset of MolBio commands that
 * currently have at least one effective chord. Used by the modal to
 * render a top-of-list "Your hotkeys" cluster that shows every binding
 * the user has made, regardless of category. Retired commands stay in
 * this list when bound, so users can find and remove those bindings.
 *
 * Returns a single `BuiltShortcutGroup` so the modal can append it to
 * the head of the live group list without a separate code path.
 */
export function buildPluginHotkeysGroup(
  opts: BuildOptions,
  title = "Your hotkeys",
): BuiltShortcutGroup | null {
  const prefix = opts.pluginPrefix ?? "molbio";
  const fullPrefix = `${prefix}:`;

  const rows: BuiltShortcutRow[] = [];
  for (const id of Object.keys(opts.commands)) {
    if (!id.startsWith(fullPrefix)) continue;
    const command = opts.commands[id];
    if (!command || typeof command.name !== "string") continue;

    const chords = resolveEffectiveHotkeys(command, opts.customKeys).map(formatChord);
    if (chords.length === 0) continue;

    const shortId = id.slice(fullPrefix.length);
    // This list isn't under a category header (the section is a flat
    // "all chords" view), so keep the `Category: Title` form intact — it
    // conveys grouping the section header doesn't.
    const category = deriveCategory(command.name);
    const display = deriveDisplayName(command.name, category, true);
    rows.push({
      chords,
      keys: chords.join(", "),
      description: display,
      commandId: shortId,
      commandName: command.name,
    });
  }

  if (rows.length === 0) return null;

  // Sort by chord first (so users scanning for "Mod+Shift+…" find
  // related chords together), then by name as a tiebreaker.
  rows.sort((a, b) => {
    if (a.keys !== b.keys) return a.keys.localeCompare(b.keys);
    return a.description.localeCompare(b.description);
  });

  return { title, shortcuts: rows };
}
