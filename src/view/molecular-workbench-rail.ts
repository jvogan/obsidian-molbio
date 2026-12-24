import * as Obsidian from "obsidian";
import { setIcon, setTooltip } from "obsidian";
import { clearObsidianTooltips } from "./tooltip-utils";
import { setupAccessibleTablist, type AccessibleTablistController } from "./ui-utils";
import {
  WORKBENCH_RIGHT_RAIL_TABS,
  type WorkbenchRightRailTab,
} from "./molecular-workbench-state";

export interface MolecularWorkbenchRailTabDefinition {
  id: WorkbenchRightRailTab;
  label: string;
  icon: string;
  ariaLabel: string;
}

export interface MolecularWorkbenchRailShell {
  panels: Record<WorkbenchRightRailTab, HTMLElement>;
  activePanel: HTMLElement;
  /** The panels container owns overflow; individual tab panels do not scroll. */
  scrollHost: HTMLElement;
  getActiveTab: () => WorkbenchRightRailTab;
  controller: AccessibleTablistController<WorkbenchRightRailTab>;
  everScrolled?: boolean;
  /**
   * Marks the Checks tab while something in the Checks panel needs a look: a
   * `data-checks-attention` attribute (styles.css draws one small dot from it)
   * and an `aria-description` saying how many. Zero removes both. The tab's name,
   * text and icon do not change.
   */
  setChecksAttention: (count: number) => void;
}

let railLabelIdSeq = 0;

/** The words a screen reader gets with the Checks tab's mark. */
export function checksAttentionDescription(count: number): string {
  return `${count} ${count === 1 ? "item" : "items"} to review`;
}

// Each tab's accessible name matches its visible label; compact CSS can hide
// the label, so the name stays on the button.
export const MOLECULAR_WORKBENCH_RAIL_TABS: readonly MolecularWorkbenchRailTabDefinition[] = [
  {
    id: "properties",
    label: "Properties",
    icon: "sliders-horizontal",
    ariaLabel: "Properties",
  },
  {
    id: "tools",
    label: "Tools",
    icon: "wrench",
    ariaLabel: "Tools",
  },
  // The section tab row already has "Features" (the feature table); the rail's panel beside the map is
  // where features are added, shown, hidden and coloured, so it is named for that.
  {
    id: "features",
    label: "Annotate",
    icon: "list-tree",
    ariaLabel: "Annotate",
  },
  {
    id: "activity",
    label: "Activity",
    icon: "history",
    ariaLabel: "Activity",
  },
  {
    id: "comments",
    label: "Comments",
    icon: "message-square",
    ariaLabel: "Comments",
  },
  {
    id: "checks",
    label: "Checks",
    icon: "badge-check",
    ariaLabel: "Checks",
  },
] as const;

export function renderMolecularWorkbenchRailShell(
  parent: HTMLElement,
  options: {
    activeTab: WorkbenchRightRailTab;
    onSelect: (id: WorkbenchRightRailTab) => void;
  },
): MolecularWorkbenchRailShell {
  parent.empty();
  parent.dataset.molbioWorkbenchRail = "tabbed";
  parent.setAttribute("role", "complementary");
  parent.removeAttribute("aria-label");
  parent.removeAttribute("aria-description");
  parent.removeAttribute("data-full-text");
  parent.removeAttribute("tabindex");

  const label = parent.createSpan({
    cls: "molbio-sr-only",
    text: "Molecular workbench right rail",
  });
  label.id = `molbio-molecular-workbench-rail-label-${++railLabelIdSeq}`;
  parent.setAttribute("aria-labelledby", label.id);

  const tablist = parent.createDiv({ cls: "molbio-molecular-workbench-rail-tabs" });
  const tablistLabel = tablist.createSpan({
    cls: "molbio-sr-only",
    text: "Molecular Workbench right rail tabs",
  });
  tablistLabel.id = `molbio-molecular-workbench-rail-tabs-label-${railLabelIdSeq}`;
  // The shell draws only tabs. Beside the pane the Inspector button in the pane
  // switches is the rail's toggle; the view adds a close that shows while the rail is a sheet.
  const body = parent.createDiv({ cls: "molbio-molecular-workbench-rail-panels" });
  const panels: Partial<Record<WorkbenchRightRailTab, HTMLElement>> = {};

  const entries = MOLECULAR_WORKBENCH_RAIL_TABS.map((definition) => {
    const button = tablist.createEl("button", {
      cls: "molbio-molecular-workbench-rail-tab",
      attr: {
        type: "button",
        "aria-label": definition.ariaLabel,
        "data-full-text": definition.label,
      },
    });
    setIcon(button.createSpan({ cls: "molbio-molecular-workbench-rail-tab-icon" }), definition.icon);
    button.createSpan({ cls: "molbio-molecular-workbench-rail-tab-label", text: definition.label });
    // The collapsed strip shows icons only: name each tab beside it, toward the content.
    // An open Inspector writes the names on the tabs, so styles.css turns the hover name off there.
    setTooltip(button, definition.ariaLabel, { placement: "left" });
    // The keyboard reaches a tab of the collapsed strip without hovering it: show
    // the same name while it has focus, and take it away when focus moves on.
    let focusTooltip = false;
    button.addEventListener("focus", () => {
      if (!button.matches(":focus-visible") || !button.closest(".molbio-molecular-workbench-rail.is-collapsed")) return;
      const showTooltip = (Obsidian as Partial<typeof Obsidian>).displayTooltip;
      if (typeof showTooltip !== "function") return;
      showTooltip(button, definition.ariaLabel, { placement: "left" });
      focusTooltip = true;
    });
    button.addEventListener("blur", () => {
      if (!focusTooltip) return;
      focusTooltip = false;
      clearObsidianTooltips(button.ownerDocument);
    });
    // A name that appeared on focus goes away on Escape while focus stays on the tab.
    // The key is not consumed, so whatever Escape did here before it still does.
    button.addEventListener("keydown", (event) => {
      if (event.key !== "Escape" || !focusTooltip) return;
      focusTooltip = false;
      clearObsidianTooltips(button.ownerDocument);
    });

    const panel = body.createDiv({
      cls: "molbio-molecular-workbench-rail-panel",
    });
    panel.dataset.workbenchRailTab = definition.id;
    panel.dataset.workbenchRailMounted = "false";
    panels[definition.id] = panel;
    return {
      id: definition.id,
      button,
      panel,
    };
  });

  let activeTab = options.activeTab;
  const tablistController = setupAccessibleTablist<WorkbenchRightRailTab>(
    tablist,
    entries,
    {
      activeId: options.activeTab,
      ariaLabel: "Molecular Workbench right rail tabs",
      onSelect: options.onSelect,
    },
  );
  const controller: AccessibleTablistController<WorkbenchRightRailTab> = {
    setActive: (id) => {
      activeTab = id;
      tablistController.setActive(id);
    },
  };
  tablist.removeAttribute("aria-label");
  tablist.setAttribute("aria-labelledby", tablistLabel.id);

  const expectedIds = new Set<WorkbenchRightRailTab>(WORKBENCH_RIGHT_RAIL_TABS);
  for (const definition of MOLECULAR_WORKBENCH_RAIL_TABS) {
    if (!expectedIds.has(definition.id)) {
      throw new Error(`Unknown Molecular Workbench rail tab: ${definition.id}`);
    }
  }

  return {
    panels: panels as Record<WorkbenchRightRailTab, HTMLElement>,
    activePanel: panels[options.activeTab] ?? panels.properties!,
    scrollHost: body,
    getActiveTab: () => activeTab,
    controller,
    everScrolled: false,
    setChecksAttention: (count) => {
      const checks = entries.find((entry) => entry.id === "checks")?.button;
      if (!checks) return;
      if (count > 0) {
        const description = checksAttentionDescription(count);
        if (checks.dataset.checksAttention !== "true") checks.dataset.checksAttention = "true";
        if (checks.getAttribute("aria-description") !== description) checks.setAttribute("aria-description", description);
      } else {
        if (checks.dataset.checksAttention !== undefined) delete checks.dataset.checksAttention;
        if (checks.hasAttribute("aria-description")) checks.removeAttribute("aria-description");
      }
    },
  };
}
