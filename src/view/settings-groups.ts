/**
 * settings-groups.ts — setting groups for the MolBio settings tab.
 *
 * Obsidian's settings have no collapsible group, so a section most people
 * never need (Layout, Advanced) is an ordinary SettingGroup with one row whose
 * Show/Hide button reveals the section body. The body renders the first time
 * it opens, so a closed section costs nothing to build.
 */
import { SettingGroup, type ButtonComponent, type Setting } from "obsidian";

/**
 * Why a folder path typed in Settings cannot be used, or null when it can.
 * Blank is fine: it means the default location. Paths stay inside the vault.
 */
export function folderSettingError(raw: string): string | null {
  const path = raw.trim();
  if (!path) return null;
  if (path.startsWith("/") || /^[a-z]:/i.test(path)) return "Use a folder inside this vault, without a leading slash.";
  if (path.split("/").includes("..")) return "Folder paths cannot contain \"..\".";
  if (/[\\:*?"<>|]/.test(path) || Array.from(path).some((ch) => ch.charCodeAt(0) < 0x20)) return "Folder names cannot contain \\ : * ? \" < > | characters.";
  return null;
}

/**
 * Add a row to a group and return it. SettingGroup.addSetting takes a
 * callback; returning the row lets each setting read as one chain.
 */
export function addSettingRow(group: SettingGroup): Setting {
  let row = null as Setting | null;
  group.addSetting((setting) => { row = setting; });
  if (!row) throw new Error("SettingGroup.addSetting did not create a row");
  return row;
}

export interface SettingsDisclosureOptions {
  heading: string;
  name: string;
  desc: string;
  open: boolean;
  /** Fills the body the first time the section opens. */
  render: (bodyEl: HTMLElement) => void;
  /** Called after the person shows or hides the section. */
  onToggle?: (open: boolean) => void;
}

export interface SettingsDisclosure {
  /** The group that holds the heading and the Show/Hide row. */
  groupEl: HTMLElement;
  bodyEl: HTMLElement;
  setOpen(open: boolean): void;
}

let nextBodyId = 0;

export function addSettingsDisclosure(containerEl: HTMLElement, options: SettingsDisclosureOptions): SettingsDisclosure {
  const bodyId = `molbio-settings-section-${++nextBodyId}`;
  let button: ButtonComponent | null = null;
  const group = new SettingGroup(containerEl).setHeading(options.heading);
  // The constructor appends the group element; the typings do not expose it.
  const groupEl = containerEl.lastElementChild as HTMLElement;
  addSettingRow(group)
    .setName(options.name)
    .setDesc(options.desc)
    .addButton((btn) => {
      button = btn;
      btn.buttonEl.setAttribute("aria-controls", bodyId);
      btn.onClick(() => {
        const open = bodyEl.hidden;
        setOpen(open);
        options.onToggle?.(open);
      });
    });
  const bodyEl = containerEl.createDiv({ cls: "molbio-settings-disclosure-body", attr: { id: bodyId } });
  let rendered = false;
  const setOpen = (open: boolean): void => {
    if (open && !rendered) {
      rendered = true;
      options.render(bodyEl);
    }
    bodyEl.hidden = !open;
    button?.setButtonText(open ? "Hide" : "Show");
    button?.buttonEl.setAttribute("aria-expanded", String(open));
    button?.buttonEl.setAttribute("aria-label", `${open ? "Hide" : "Show"} ${options.heading}`);
  };
  setOpen(options.open);
  return { groupEl, bodyEl, setOpen };
}
