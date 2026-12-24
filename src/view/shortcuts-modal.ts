/**
 * shortcuts-modal.ts — Keyboard shortcut reference overlay.
 *
 * Shows the MolBio hotkeys the user has set, the keys that work inside
 * MolBio views, and (on request) every MolBio command. MolBio ships no
 * default hotkeys, so "Set hotkeys" opens Settings → Hotkeys filtered to
 * MolBio. Opened via the "?" key when the panel is focused, or via the
 * command palette.
 */

import { App, setIcon, setTooltip } from "obsidian";
import { MolBioModal } from "./molbio-modal";
import { notify } from "../util/notify";
import { isMacOS } from "../util/platform";
import { currentPaletteHotkeys, type PageHotkeyHostLike } from "./embedded-page-focus";
import {
  buildLiveShortcutGroups,
  buildPluginHotkeysGroup,
  type LiveCommand,
  type LiveHotkey,
} from "./shortcuts-registry";

/**
 * Runtime shape of Obsidian's private `app.setting` registry. The Hotkeys
 * tab id is `"hotkeys"`. Typed structurally so no private API symbols are
 * imported; each member is feature-detected at call time, and the caller shows
 * a manual path when any link in the chain is missing. Current Obsidian builds
 * expose `setQuery` on the Hotkeys tab (its own plugin-card "Hotkeys" button
 * calls it); older builds only expose the search input.
 */
interface ObsidianHotkeysTab {
  setQuery?: (query: string) => void;
  searchComponent?: { inputEl?: HTMLInputElement };
  searchInputEl?: HTMLInputElement;
}
interface ObsidianSettingApi {
  open(): void;
  openTabById(id: string): ObsidianHotkeysTab | null | undefined;
}

/**
 * Open Settings → Hotkeys with its search set to `query`, the way
 * Obsidian's own "Hotkeys" button on a plugin card does. Returns false
 * when the private settings API is missing or throws, so the caller can
 * show a manual path instead.
 */
export function openHotkeySettings(app: App, query: string): boolean {
  const setting = (app as unknown as { setting?: ObsidianSettingApi }).setting;
  if (!setting || typeof setting.open !== "function" || typeof setting.openTabById !== "function") {
    return false;
  }
  try {
    setting.open();
    const tab = setting.openTabById("hotkeys");
    if (!tab) return false;
    if (typeof tab.setQuery === "function") {
      tab.setQuery(query);
      return true;
    }
    const input = tab.searchComponent?.inputEl ?? tab.searchInputEl;
    if (input) {
      input.value = query;
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.focus();
    }
    // The Hotkeys tab is open even when the search can't be pre-filled.
    return true;
  } catch (err) {
    console.warn("[molbio shortcuts] could not open Settings → Hotkeys", err);
    return false;
  }
}

/**
 * Runtime shapes for the live command registry. Obsidian does not expose
 * `app.commands` or `app.hotkeyManager` in its public types (both have been
 * stable since Obsidian 0.x), so they are cast through `unknown`, which also
 * lets callers and tests supply fakes.
 */
interface ObsidianCommandsApi {
  commands: Record<string, LiveCommand>;
}
interface ObsidianHotkeyManagerApi {
  customKeys?: Record<string, LiveHotkey[]>;
}

// ────────────────────────────────────────────────────────────────────────────
// Platform-aware key formatting
// ────────────────────────────────────────────────────────────────────────────

function formatModKey(): string {
  return isMacOS() ? "⌘" : "Ctrl";
}

/**
 * Replace platform-neutral mod-key tokens ("Cmd/Ctrl", "Mod") with the
 * correct symbol for the running platform. Only the literal "Cmd/Ctrl + …"
 * combos are rewritten; "MolBio: …" command-name rows are left alone (they are
 * command palette strings, not key combos).
 *
 * Returns a flat string, used for the search haystack and section titles. The
 * DOM rendering pass uses `renderKbdChord` instead so each key gets its own
 * `<kbd>` element.
 */
function formatHotkey(combo: string): string {
  return combo
    .replace(/\bCmd\/Ctrl\b/g, formatModKey())
    .replace(/\bMod\b/g, formatModKey());
}

/**
 * Wrap each modifier and key in its own
 * `<kbd class="molbio-shortcuts-kbd">` element inside a
 * `<span class="molbio-shortcuts-kbd-chord">` wrapper, so styles can give
 * each key a physical-key look.
 *
 * Splitting rules:
 * - "MolBio: <name>" command-name rows are kept as a single kbd (they
 *   are palette strings, not chord combos, and splitting on `:` would
 *   make them unreadable).
 * - Everything else splits on `+` (with optional surrounding spaces).
 *   Each trimmed token becomes its own `<kbd>`. Empty tokens are
 *   skipped.
 * - Single-token strings ("?", "Escape", "Scroll wheel") still get the
 *   wrapper + one `<kbd>` so CSS targeting is consistent.
 */
function renderKbdChord(parent: HTMLElement, combo: string): HTMLElement {
  const wrapper = parent.createSpan({
    cls: "molbio-shortcuts-key molbio-shortcuts-kbd-chord",
  });
  const formatted = formatHotkey(combo);

  // Command-name rows (palette strings) are not split; they are detected by the
  // "MolBio: " prefix that every palette command carries.
  //
  // The prefix repeats on every row of the commands group, so it goes in a muted
  // span and the command name (the part the user scans for) dominates the row.
  // Both spans live inside the same `<kbd>` so assistive tech announces the full
  // string.
  if (formatted.startsWith("MolBio:")) {
    const kbd = wrapper.createEl("kbd", {
      cls: "molbio-shortcuts-kbd molbio-shortcuts-kbd-command",
    });
    // Match "MolBio:" with optional trailing whitespace so the muted
    // segment captures the literal prefix the user sees in the palette.
    const m = formatted.match(/^(MolBio:\s*)(.*)$/);
    if (m) {
      kbd.createSpan({
        cls: "molbio-shortcuts-kbd-prefix",
        text: m[1],
      });
      kbd.createSpan({
        cls: "molbio-shortcuts-kbd-name",
        text: m[2],
      });
    } else {
      // Defensive fallback if the regex ever fails to match (it should not, given
      // the startsWith guard).
      kbd.setText(formatted);
    }
    return wrapper;
  }

  appendChordKeys(wrapper, formatted);
  return wrapper;
}

/** Append one chord's keys (split on `+`) as `<kbd>` elements. */
function appendChordKeys(wrapper: HTMLElement, formatted: string): void {
  // A literal plus key is an alternative to "=" in the sequence view.
  if (formatted === "+") {
    wrapper.createEl("kbd", { text: "+", cls: "molbio-shortcuts-kbd" });
    return;
  }
  const tokens = formatted
    .split(/\s*\+\s*/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0);

  if (tokens.length === 0) {
    // Defensive — should never happen for non-empty input, but emit a
    // single empty kbd to keep the chord wrapper visually balanced.
    wrapper.createEl("kbd", { cls: "molbio-shortcuts-kbd" });
    return;
  }

  tokens.forEach((tok, idx) => {
    if (idx > 0) {
      // Visual separator between keys: a span (not a kbd) so styles can render it
      // as a faint "+" glyph without inheriting key chrome.
      wrapper.createSpan({ cls: "molbio-shortcuts-kbd-sep", text: "+" });
    }
    wrapper.createEl("kbd", {
      text: tok,
      cls: "molbio-shortcuts-kbd",
    });
  });
}

/**
 * Render every chord bound to one command in a single key box, joined by
 * a muted "or", so a command with two hotkeys still takes one row.
 */
function renderKbdChords(parent: HTMLElement, combos: readonly string[]): HTMLElement {
  if (combos.length === 1) return renderKbdChord(parent, combos[0]);
  const wrapper = parent.createSpan({
    cls: "molbio-shortcuts-key molbio-shortcuts-kbd-chord",
  });
  combos.forEach((combo, idx) => {
    if (idx > 0) wrapper.createSpan({ cls: "molbio-shortcuts-kbd-or", text: "or" });
    appendChordKeys(wrapper, formatHotkey(combo));
  });
  return wrapper;
}

// ────────────────────────────────────────────────────────────────────────────
// Scope qualifier extraction
// ────────────────────────────────────────────────────────────────────────────

/**
 * The trailing "(anywhere)" or "(panel focused)" qualifier is the main
 * scoping cue on each row. It is stripped from the description text so it can
 * be shown as a separate pill.
 *
 * Recognised forms (case-insensitive):
 * - "(anywhere)"
 * - "(panel focused)"
 * - "(when plasmid panel is focused)" → normalised to "panel focused"
 *
 * Returns the cleaned description (trailing whitespace trimmed) plus the
 * scope label without parentheses, or no scope when the description carries
 * no recognised cue.
 */
function extractScope(description: string): { text: string; scope?: string } {
  const scopePatterns: Array<{ re: RegExp; label: string }> = [
    { re: /\s*\(anywhere\)\s*$/i, label: "anywhere" },
    { re: /\s*\(when plasmid panel is focused\)\s*$/i, label: "panel focused" },
    { re: /\s*\(panel focused\)\s*$/i, label: "panel focused" },
  ];
  for (const { re, label } of scopePatterns) {
    if (re.test(description)) {
      return { text: description.replace(re, "").trimEnd(), scope: label };
    }
  }
  return { text: description };
}

// ────────────────────────────────────────────────────────────────────────────
// Shortcut data
// ────────────────────────────────────────────────────────────────────────────

interface ShortcutRow {
  keys: string;
  /** Every chord bound to a live command. When present the renderer
   * shows all of them in one key box; static rows use `keys`. */
  chords?: string[];
  description: string;
  /**
   * Short-form command id (no plugin prefix) for rows whose chord can be
   * rebound through Obsidian's Hotkeys settings. When present, the renderer
   * emits an inline `molbio-shortcuts-rebind-btn` that opens the Hotkeys tab
   * with the command name pre-filled in the search input. Omitted for rows with
   * no rebindable command (for example the static `?` panel-focused chord and
   * scroll-wheel gestures).
   */
  commandId?: string;
  /** Command name (without "MolBio:" prefix) used to
   * pre-fill Obsidian's Hotkeys search input when the rebind button is
   * clicked. Falls back to the command id when missing. Kept separate
   * from `keys` because `keys` carries the chord glyph, not the name. */
  commandName?: string;
  /** When true, the underlying command has no hotkey assigned.
   * The renderer shows a dimmed "No hotkey" placeholder instead of an
   * empty `<kbd>`, and the set-hotkey button still appears so the user
   * can add one in a click. */
  noChord?: boolean;
}

interface LinkRow {
  label: string;
  href: string;
}

interface ShortcutGroup {
  title: string;
  /** Keyboard shortcut rows (normal groups). Mutually exclusive with linkRows. */
  shortcuts?: ShortcutRow[];
  /** External documentation links (Help & Documentation group only). */
  linkRows?: LinkRow[];
  /** Shown in place of rows when the group has none (e.g. no hotkeys
   * set yet). Hidden while a search query is active. */
  emptyText?: string;
}

/**
 * Only DOM-interaction groups are static. Everything that maps to an
 * `app.commands.commands` entry is rendered live at modal open time from
 * `buildLiveShortcutGroups()`, so the list cannot drift from the registry.
 *
 * The `?` row lives in the static "Plasmid panel" group because it is a
 * panel-scoped DOM key handler in plasmid-view.ts, not a registered command.
 */
const STATIC_SHORTCUT_GROUPS: ShortcutGroup[] = [
  {
    title: "Plasmid panel",
    shortcuts: [
      { keys: "?", description: "Open this list (panel focused)" },
    ],
  },
  {
    title: "Map navigation",
    shortcuts: [
      { keys: "Cmd/Ctrl + Scroll wheel", description: "Zoom at cursor position" },
      { keys: "Space + drag", chords: ["Space + drag", "Middle-button drag"], description: "Pan the map" },
      { keys: "Double-click map background", description: "Reset to default view" },
    ],
  },
  {
    title: "Feature selection",
    shortcuts: [
      { keys: "Click", description: "Select a feature" },
      { keys: "Cmd/Ctrl + Click", description: "Toggle feature in selection" },
      { keys: "Shift + Click", description: "Range select features" },
      { keys: "Cmd/Ctrl + A", description: "Select all features" },
      { keys: "Escape", description: "Clear selection" },
      { keys: "Up or Down", chords: ["Up", "Down"], description: "Navigate feature list" },
      { keys: "Enter", description: "Edit selected feature" },
      { keys: "Delete or Backspace", chords: ["Delete", "Backspace"], description: "Delete selected feature" },
    ],
  },
  {
    title: "Feature editing",
    shortcuts: [
      { keys: "Double-click feature name", description: "Inline rename (Enter to commit, Esc to cancel)" },
      { keys: "Drag endpoint handle", description: "Resize feature (when single-selected)" },
      { keys: "Cmd/Ctrl + Z", description: "Undo edit (panel focused)" },
      { keys: "Cmd/Ctrl + Shift + Z", description: "Redo edit (panel focused)" },
    ],
  },
  {
    title: "Feature list",
    shortcuts: [
      { keys: "Double-click row", description: "Zoom to feature on map" },
      { keys: "Right-click row", description: "Context menu (Edit, Delete, Copy, Analyze)" },
      { keys: "Double-click map arc", description: "Zoom to feature" },
      { keys: "Right-click map arc", description: "Feature context menu" },
    ],
  },
  // Command groups are not listed here: they render live from
  // `app.commands.commands` via `buildLiveShortcutGroups()`, so every
  // registered command appears automatically. Categories come from each
  // command's name prefix ("Library: …" → Library, "Run: …" → Run, etc.) and
  // the user's customKeys overrides are respected.
  {
    title: "Sequence view",
    shortcuts: [
      { keys: "= or +", chords: ["=", "+"], description: "Show 10 more bases per row" },
      { keys: "- or _", chords: ["-", "_"], description: "Show 10 fewer bases per row" },
      { keys: "Cmd/Ctrl + A", description: "Select all bases" },
      { keys: "Cmd/Ctrl + C", description: "Copy selected sequence" },
      { keys: "← →", description: "Move cursor one base" },
      { keys: "Shift + ← →", description: "Extend selection one base" },
      { keys: "Home or End", chords: ["Home", "End"], description: "Jump to row start or end" },
      { keys: "Cmd/Ctrl + Home or End", chords: ["Cmd/Ctrl + Home", "Cmd/Ctrl + End"], description: "Jump to sequence start or end" },
      { keys: "Cmd/Ctrl + F", description: "Focus search bar" },
      { keys: "Cmd/Ctrl + Z", description: "Undo last sequence edit" },
    ],
  },
];

// ────────────────────────────────────────────────────────────────────────────
// Modal
// ────────────────────────────────────────────────────────────────────────────

/**
 * Each rendered row is tracked with its precomputed lowercased haystack so
 * input keystrokes toggle `style.display` instead of rebuilding the result
 * grid. This avoids flashing, lost focus and scroll jumps on every keystroke.
 */
interface RowEntry {
  el: HTMLElement;
  haystack: string;
}

/**
 * A section and its child row indices, so a whole group can be hidden when
 * all of its rows are filtered out.
 */
interface SectionEntry {
  el: HTMLElement;
  /** The group heading; while a search is active it carries the number of matching rows. */
  title: HTMLElement;
  /** Indices into the rowEntries array. */
  rowIndices: number[];
}

/**
 * The first-hour guide at the top of Help: what the four kinds of note are and
 * which button on Home makes each. The button names are Home's own labels.
 */
export const GETTING_STARTED_HEADING = "Getting started";
export const GETTING_STARTED_LEDE = "Four places to start. Home makes each one.";
const ADD_MAP_GUIDE_ITEM = {
  term: "Add a map",
  text: "On Home, choose Start with a sequence to make a map. If you chose Length-only map, you can add bases later with Add sequence… in the note or the Workbench.",
};
const ADD_MAP_HELP_SEARCH = `${ADD_MAP_GUIDE_ITEM.term} ${ADD_MAP_GUIDE_ITEM.text}`.toLowerCase();
export const GETTING_STARTED_ITEMS: ReadonlyArray<{ term: string; text: string }> = [
  { term: "Project", text: "A project note links the entries and results you add to it. On Home, choose New project." },
  { term: "Entry", text: "A note of what you did and found. On Home, choose New entry." },
  { term: "Sequence", text: "A plasmid or other DNA, with its map and features. On Home, choose Start with a sequence, or Plasmid picker to try one." },
  { term: "Stock", text: "A tube, strain or oligo you have, and where it is kept. On Home, open Inventory, then choose Register new item." },
  ADD_MAP_GUIDE_ITEM,
];
export const GETTING_STARTED_WELCOME = "The Welcome link at the foot of Home shows the welcome screen again.";

/** "Cmd+P" for the command palette's hotkey as it stands now, or null when the person cleared it. */
export function describeCommandPaletteHotkey(app: PageHotkeyHostLike): string | null {
  const mac = isMacOS();
  const names: Record<string, string> = mac
    ? { Mod: "Cmd", Meta: "Cmd", Ctrl: "Ctrl", Alt: "Option", Shift: "Shift" }
    : { Mod: "Ctrl", Meta: "Win", Ctrl: "Ctrl", Alt: "Alt", Shift: "Shift" };
  const hotkey = currentPaletteHotkeys(app)[0];
  if (!hotkey?.key) return null;
  const mods = hotkey.modifiers.flatMap((name) => name.split(",")).map((name) => name.trim()).filter(Boolean);
  const label = hotkey.key.length === 1 ? hotkey.key.toUpperCase() : hotkey.key;
  return [...mods.map((name) => names[name] ?? name), label].join("+");
}

/** The last line of the guide: the Welcome link and how to reach the palette (Help itself holds the keyboard). */
export function gettingStartedFoot(app: PageHotkeyHostLike): string {
  const hotkey = describeCommandPaletteHotkey(app);
  return `${GETTING_STARTED_WELCOME} To search the available commands, close Help and open the command palette. ${
    hotkey ? `Its hotkey is ${hotkey}.` : "It has no hotkey now; set one in Settings, then Hotkeys."}`;
}

export class ShortcutsModal extends MolBioModal {
  private query = "";
  private resultsEl: HTMLElement | null = null;
  /** Tracked rows and sections for show/hide filtering. */
  private rowEntries: RowEntry[] = [];
  private sectionEntries: SectionEntry[] = [];
  private emptyEl: HTMLElement | null = null;
  private hintEl: HTMLElement | null = null;
  private mapHelpEl: HTMLElement | null = null;
  /**
   * When on, every MolBio command appears, grouped by area, with its hotkeys
   * or "No hotkey". Off by default: the list then shows the user's hotkeys and
   * the in-view keys only.
   */
  private showNoChordCommands = false;

  constructor(app: App) {
    // A single-column list reads best at the medium width; the content
    // fills the frame (styles.css `.molbio-shortcuts-modal`).
    super(app, { title: "Help", size: "md" });
  }

  onOpen(): void {
    super.onOpen();
    const { contentEl } = this;
    this.query = "";
    contentEl.empty();
    contentEl.addClass("molbio-shortcuts-modal");

    // The search box and the "Show all commands" toggle share one toolbar row at
    // the top of the modal. Flipping the toggle rebuilds the list because the row
    // inventory changes.
    const toolbar = contentEl.createDiv({ cls: "molbio-shortcuts-toolbar" });

    const search = toolbar.createEl("input", {
      cls: "molbio-shortcuts-search",
      attr: {
        type: "search",
        placeholder: "Search Help",
        "aria-label": "Search Help",
        autocomplete: "off",
        spellcheck: "false",
      },
    });
    // "Show all commands" toggle, wrapped in a <label> so the checkbox and its
    // text are a single click target.
    const toggleLabel = toolbar.createEl("label", {
      cls: "molbio-shortcuts-toggle",
    });
    const toggle = toggleLabel.createEl("input", {
      attr: { type: "checkbox" },
    });
    toggle.checked = this.showNoChordCommands;
    toggleLabel.appendText(" Show all commands");
    setTooltip(toggleLabel, "List every MolBio command, with or without a hotkey");
    toggle.addEventListener("change", () => {
      this.showNoChordCommands = toggle.checked;
      // Rebuild rather than re-show/hide — the row inventory changes
      // wholesale when chord-less rows appear, and the rowEntries cache
      // would otherwise lose its 1:1 mapping with the DOM grid.
      this.renderShortcutResults();
    });

    // MolBio ships no default hotkeys, so this is the way to add them:
    // Settings → Hotkeys, filtered to MolBio commands.
    const setHotkeysBtn = toolbar.createEl("button", {
      cls: "molbio-shortcuts-set-hotkeys",
      text: "Set hotkeys",
      attr: { type: "button" },
    });
    setTooltip(setHotkeysBtn, "Open Settings → Hotkeys filtered to MolBio");
    setHotkeysBtn.addEventListener("click", () => this.openHotkeys("MolBio"));

    // Keep the toolbar in place as the guide gives way to search results.
    const guide = contentEl.createEl("section", {
      cls: "molbio-shortcuts-guide",
      attr: { "aria-labelledby": "molbio-shortcuts-guide-heading" },
    });
    guide.createEl("h3", { cls: "molbio-shortcuts-guide-heading", text: GETTING_STARTED_HEADING, attr: { id: "molbio-shortcuts-guide-heading" } });
    guide.createEl("p", { cls: "molbio-shortcuts-guide-text", text: GETTING_STARTED_LEDE });
    const items = guide.createEl("dl", { cls: "molbio-shortcuts-guide-list" });
    for (const item of GETTING_STARTED_ITEMS) {
      items.createEl("dt", { text: item.term });
      items.createEl("dd", { text: item.text });
    }
    guide.createEl("p", { cls: "molbio-shortcuts-guide-text", text: gettingStartedFoot(this.app as unknown as PageHotkeyHostLike) });

    const mapHelp = contentEl.createEl("section", { cls: "molbio-shortcuts-guide" });
    mapHelp.hidden = true;
    const mapAnswer = mapHelp.createEl("dl", { cls: "molbio-shortcuts-guide-list" });
    mapAnswer.createEl("dt", { text: ADD_MAP_GUIDE_ITEM.term });
    mapAnswer.createEl("dd", { text: ADD_MAP_GUIDE_ITEM.text });
    this.mapHelpEl = mapHelp;
    this.resultsEl = contentEl.createDiv({ cls: "molbio-shortcuts-results" });
    this.renderShortcutResults();

    search.addEventListener("input", () => {
      this.query = search.value.trim().toLowerCase();
      guide.hidden = this.query !== "";
      this.updateShortcutVisibility();
    });
    setTimeout(() => search.focus(), 50);
  }

  /**
   * Read the live command registry and per-command hotkey overrides from
   * Obsidian's runtime so the list reflects what is actually bound. Both are
   * private API: they are cast through `unknown` and missing fields are
   * tolerated. If the lookup fails entirely, an empty registry is used, which
   * renders only the static DOM-interaction groups instead of failing the
   * modal.
   */
  private readLiveRegistry(): {
    commands: Record<string, LiveCommand>;
    customKeys: Record<string, LiveHotkey[]> | undefined;
  } {
    const cmdsApi = (this.app as unknown as { commands?: ObsidianCommandsApi })
      .commands;
    const hkmgrApi = (
      this.app as unknown as { hotkeyManager?: ObsidianHotkeyManagerApi }
    ).hotkeyManager;
    return {
      commands: cmdsApi?.commands ?? {},
      customKeys: hkmgrApi?.customKeys,
    };
  }

  /**
   * Assemble the rendered group list by merging the live registry-derived
   * groups with the static DOM-interaction groups. Each command appears at most
   * once in either state.
   *
   * Order (top to bottom):
   *   1. "Show all commands" OFF: Your hotkeys — every MolBio command the
   *      user has bound, or an empty state pointing at "Set hotkeys".
   *      "Show all commands" ON: every command grouped by area, each row
   *      showing its hotkeys or "No hotkey".
   *   2. Static DOM-interaction groups — Plasmid panel, Map navigation,
   *      Feature selection / editing / list, Sequence view.
   */
  private composeGroupsForRender(): ShortcutGroup[] {
    const { commands, customKeys } = this.readLiveRegistry();
    const groups: ShortcutGroup[] = [];

    if (!this.showNoChordCommands) {
      // ── 1a. Your hotkeys (live) ──────────────────────────────────────
      const yourHotkeys = buildPluginHotkeysGroup({ commands, customKeys });
      groups.push({
        title: "Your hotkeys",
        shortcuts: (yourHotkeys?.shortcuts ?? []).map((r) => ({
          keys: r.keys,
          chords: r.chords,
          description: r.description,
          commandId: r.commandId,
          commandName: r.commandName,
        })),
        emptyText: "No MolBio hotkeys yet. Choose Set hotkeys to assign keys to any command.",
      });
    } else {
      // ── 1b. All commands grouped by area (live) ──────────────────────
      const liveByCategory = buildLiveShortcutGroups({
        commands,
        customKeys,
        showAllCommands: true,
      });
      for (const g of liveByCategory) {
        groups.push({
          title: g.title,
          shortcuts: g.shortcuts.map((r) => ({
            keys: r.keys,
            chords: r.chords,
            description: r.description,
            commandId: r.commandId,
            commandName: r.commandName,
            noChord: r.noChord,
          })),
        });
      }
    }

    // ── 2. Static DOM-interaction groups ────────────────────────────────
    for (const g of STATIC_SHORTCUT_GROUPS) {
      groups.push(g);
    }

    return groups;
  }

  /**
   * Build the full grid once. Later keystrokes call `updateShortcutVisibility()`
   * to toggle `style.display` on the pre-built rows and sections instead of
   * emptying and recreating them. The "Show all commands" toggle does rebuild,
   * because the row inventory changes when chord-less rows enter or leave the
   * live groups; that cost is per toggle, not per keystroke.
   *
   * Rows come from `composeGroupsForRender()`, which merges the live
   * registry-derived groups with the static DOM-interaction groups.
   */
  private renderShortcutResults(): void {
    const host = this.resultsEl;
    if (!host) return;
    host.empty();
    this.rowEntries = [];
    this.sectionEntries = [];

    const groupsForRender = this.composeGroupsForRender();

    for (const group of groupsForRender) {
      const shortcuts = group.shortcuts ?? [];
      const linkRows = group.linkRows ?? [];

      // Skip groups with no renderable rows up front so we don't emit
      // an empty section that would later have nothing to show/hide.
      // A group with `emptyText` still renders so its empty state shows.
      const rowCount = shortcuts.length + linkRows.length;
      if (rowCount === 0 && !group.emptyText) continue;

      const section = host.createDiv({ cls: "molbio-shortcuts-section" });
      const titleEl = section.createEl("h4", {
        text: formatHotkey(group.title),
        cls: "molbio-shortcuts-group-title",
      });

      // Small row count next to each group title so users can see at a glance how
      // many commands a category contains. Exposed as a data attribute for theme
      // styling, which keeps the DOM small.
      if (rowCount > 0) titleEl.setAttribute("data-row-count", String(rowCount));

      if (rowCount === 0 && group.emptyText) {
        section.createEl("p", {
          cls: "molbio-shortcuts-group-empty",
          text: group.emptyText,
        });
      }

      const grid = section.createDiv({ cls: "molbio-shortcuts-grid" });
      const rowIndices: number[] = [];

      if (group.linkRows) {
        // ── Documentation link rows ──────────────────────────────────────
        for (const link of linkRows) {
          const row = grid.createDiv({ cls: "molbio-shortcuts-row" });
          row.createEl("a", {
            text: link.label,
            href: link.href,
            cls: "molbio-shortcuts-key molbio-shortcuts-link",
            attr: { target: "_blank", rel: "noopener noreferrer" },
          });
          row.createSpan({
            text: link.href,
            cls: "molbio-shortcuts-desc",
          });
          // Lowercase haystack for filtering, built once per row so input filtering is
          // O(n) string operations.
          const haystack =
            `${group.title} ${link.label} ${link.href}`.toLowerCase();
          rowIndices.push(this.rowEntries.length);
          this.rowEntries.push({ el: row, haystack });
        }
      } else if (group.shortcuts) {
        // ── Keyboard shortcut rows ────────────────────────────────────────
        for (const s of shortcuts) {
          const row = grid.createDiv({ cls: "molbio-shortcuts-row" });
          if (s.noChord) row.addClass("molbio-shortcuts-row-no-chord");

          if (s.noChord) {
            // Hotkey-less rows (listed when "Show all commands" is on): show a muted "No
            // hotkey" placeholder where the kbd glyphs would be; the set-hotkey button on
            // the right opens Obsidian's Hotkeys settings for this command.
            row.createSpan({
              cls: "molbio-shortcuts-key molbio-shortcuts-kbd-chord molbio-shortcuts-kbd-empty",
              text: "No hotkey",
            });
          } else if (s.chords && s.chords.length > 0) {
            // One key box per command, listing every chord bound to it.
            renderKbdChords(row, s.chords);
          } else {
            // Per-key `<kbd>` markup inside a `molbio-shortcuts-kbd-chord` wrapper so
            // styles can give each modifier/key a physical-key look.
            renderKbdChord(row, s.keys);
          }

          // Split "(anywhere)" / "(panel focused)" off the description and show it as
          // a scope pill next to the cleaned text; a description without a scope cue
          // renders as plain text.
          const { text: descText, scope } = extractScope(s.description);
          const desc = row.createSpan({ cls: "molbio-shortcuts-desc" });
          desc.setText(descText);
          if (scope) {
            const pill = desc.createSpan({
              cls: `molbio-shortcuts-scope-pill molbio-shortcuts-scope-${scope.replace(/\s+/g, "-")}`,
              text: scope,
            });
            // Spacing belongs to layout, not text — keep the pill as
            // an inline element so it flows next to the description
            // without manual whitespace.
            pill.setAttribute("aria-label", `Scope: ${scope}`);
          }

          // Inline set-hotkey button per row, only for rows that map to a registered
          // Obsidian command (the `?` panel-focused key is skipped: it is a
          // panel-scoped key handler, not a command). Click opens Settings → Hotkeys
          // searched to this command.
          if (s.commandId) {
            this.renderRebindButton(row, s.commandId, s.commandName ?? s.commandId);
          }

          // Lowercase haystack for filtering. The `formatHotkey` variant is included so
          // a search for "⌘" matches the same row as "Mod" or "Cmd".
          const haystack =
            `${group.title} ${s.keys} ${s.description} ${formatHotkey(s.keys)}`.toLowerCase();
          rowIndices.push(this.rowEntries.length);
          this.rowEntries.push({ el: row, haystack });
        }
      }

      this.sectionEntries.push({ el: section, title: titleEl, rowIndices });
    }

    // Pre-build the empty-state container: hidden by default, shown by
    // `updateShortcutVisibility()` when no rows match the current query.
    this.emptyEl = host.createDiv({
      cls: "molbio-modal-empty-state",
      attr: { role: "status" },
    });
    this.emptyEl.hide();

    // The `?` key is listed under "Plasmid panel" above, so the closing
    // tip only points at the palette, where every command runs.
    this.hintEl = host.createDiv({ cls: "molbio-shortcuts-hint" });
    this.hintEl.setText(
      "Every MolBio command is also in the command palette. Open it and type “MolBio”.",
    );

    // First-pass visibility sync — covers the initial empty-query state.
    this.updateShortcutVisibility();
  }

  /**
   * Walk the pre-built rows and sections and toggle `style.display`: no DOM
   * allocation or listener churn, and input focus and scroll position are kept
   * because nothing is re-mounted. When a query is active, a group whose rows
   * are all filtered out hides its header too.
   */
  private updateShortcutVisibility(): void {
    if (this.rowEntries.length === 0) return;

    const q = this.query;
    const mapMatch = q !== "" && ADD_MAP_HELP_SEARCH.includes(q);
    if (this.mapHelpEl) this.mapHelpEl.hidden = !mapMatch;
    let visibleTotal = 0;
    const visibleByEntry: boolean[] = new Array(this.rowEntries.length);

    for (let i = 0; i < this.rowEntries.length; i++) {
      const entry = this.rowEntries[i];
      const show = q ? entry.haystack.includes(q) : true;
      entry.el.style.display = show ? "" : "none";
      visibleByEntry[i] = show;
      if (show) visibleTotal++;
    }

    // Section visibility: with a query, a section is hidden when none of its rows
    // match; with an empty query every section is shown.
    for (const section of this.sectionEntries) {
      let perSectionVisible = 0;
      for (const idx of section.rowIndices) {
        if (visibleByEntry[idx]) perSectionVisible++;
      }
      // A section with no rows (the "Your hotkeys" empty state) is also
      // hidden during a search, since it can't match.
      const sectionShown = q ? perSectionVisible > 0 : true;
      section.el.style.display = sectionShown ? "" : "none";
      // While searching, each group heading says how many of its rows match.
      if (q && section.rowIndices.length > 0) section.title.setAttribute("data-match-count", String(perSectionVisible));
      else section.title.removeAttribute("data-match-count");
    }

    // Empty-state + hint visibility.
    if (this.emptyEl) {
      if (visibleTotal === 0 && !mapMatch) {
        this.emptyEl.setText(
          this.showNoChordCommands
            ? `No shortcuts or commands match "${q}".`
            : `No shortcuts match "${q}". Turn on Show all commands to search every command.`,
        );
        this.emptyEl.style.removeProperty("display");
      } else {
        this.emptyEl.hide();
      }
    }
  }

  /**
   * Open Settings → Hotkeys searched to `query` and close this list so
   * the settings window isn't stacked behind it. `app.setting` is
   * private API, so when it's missing the user gets the manual path.
   */
  private openHotkeys(query: string): void {
    if (openHotkeySettings(this.app, query)) {
      this.close();
      return;
    }
    notify.warn(`Open Settings → Hotkeys and search "${query}".`);
  }

  /**
   * Per-row set-hotkey button that opens
   * Settings → Hotkeys searched to this command, so assigning or
   * changing its hotkey is one click away.
   */
  private renderRebindButton(
    rowEl: HTMLElement,
    commandId: string,
    commandName: string,
  ): void {
    const btn = rowEl.createEl("button", {
      cls: "molbio-shortcuts-rebind-btn clickable-icon",
      attr: { type: "button", "aria-label": `Set hotkey for ${commandName}` },
    });
    setIcon(btn, "keyboard");
    setTooltip(btn, "Set hotkey");

    btn.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      this.openHotkeys(commandName);
    });

    // Surface the command id in DOM so power users who
    // inspect can confirm which command the button targets. Keep it as
    // a data attribute (not visible text) so the UI stays terse.
    btn.setAttribute("data-command-id", commandId);
  }

  // Each row's lowercased haystack is computed once in the build pass
  // (renderShortcutResults) and stored on the row entry. The keystroke path
  // (updateShortcutVisibility) does a single `String.includes` per row, with
  // no per-key string allocation.

  onClose(): void {
    this.mapHelpEl = null;
    this.contentEl.empty();
    super.onClose();
  }
}
