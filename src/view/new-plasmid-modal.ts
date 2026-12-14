import { App, setIcon } from "obsidian";
import { MolBioModal } from "./molbio-modal";
import { anchorModalTop } from "./modal-layout-stability";

export type StartWithSequenceChoice =
  | "create-circular"
  | "create-linear"
  | "length-circular"
  | "length-linear"
  | "files"
  | "fasta"
  | "genbank"
  | "ab1"
  | "accession"
  | "samples"
  | "library";

export interface StartWithSequenceOption {
  id: StartWithSequenceChoice;
  icon: string;
  title: string;
  desc: string;
  meta: string;
}

interface StartWithSequenceGroup {
  /** Omitted on the import step, whose title already names the group. */
  heading?: string;
  optionIds: StartWithSequenceChoice[];
}

export const START_WITH_SEQUENCE_OPTIONS: StartWithSequenceOption[] = [
  {
    id: "create-circular",
    icon: "clipboard-paste",
    title: "Paste DNA → circular map",
    desc: "For plasmids and circular constructs.",
    meta: "Best for plasmids and circular constructs",
  },
  {
    id: "create-linear",
    icon: "align-justify",
    title: "Paste DNA → linear map",
    desc: "For fragments, amplicons, and inserts.",
    meta: "Best for fragments, amplicons, and inserts",
  },
  {
    id: "length-circular",
    icon: "circle",
    title: "Length-only map",
    desc: "Choose a length now and add bases later.",
    meta: "Sequence-required tools will explain what is missing",
  },
  {
    id: "length-linear",
    icon: "ruler",
    title: "Length-only map (linear)",
    desc: "Start a linear fragment map from name and length before bases are ready.",
    meta: "Useful for planning fragments and ordered constructs.",
  },
  {
    id: "files",
    icon: "upload",
    title: "Import files…",
    desc: "Choose FASTA, GenBank, CSV, TSV, XLSX, SnapGene (.dna), or Sanger files from disk.",
    meta: "Choose one or more files",
  },
  {
    id: "fasta",
    icon: "file-down",
    title: "FASTA",
    desc: "Create a map from a .fasta, .fa, or .fna file.",
    meta: "Choose circular or linear topology before saving",
  },
  {
    id: "genbank",
    icon: "file-down",
    title: "GenBank",
    desc: "Import sequence and features from a .gb or .gbk file.",
    meta: "Preserves feature annotations when present",
  },
  {
    id: "ab1",
    icon: "activity",
    title: "AB1 trace",
    desc: "Import a Sanger trace from an .ab1 or .abi file.",
    meta: "Choose a reference plasmid to verify against",
  },
  {
    id: "accession",
    icon: "search",
    title: "By accession",
    desc: "Fetch a sequence from NCBI or Addgene by ID.",
    meta: "Needs a network connection; pasted IDs stay intact on failure",
  },
  {
    id: "samples",
    icon: "flask-conical",
    title: "Sample plasmids",
    desc: "Open a bundled example such as pUC19 or Demo-pET28a-His-GFP.",
    meta: "Good for trying MolBio before you have your own sequence",
  },
  {
    id: "library",
    icon: "database",
    title: "Open Notebook",
    desc: "Browse existing plasmids, proteins, reports, review items, and recent activity.",
    meta: "Use when the construct may already exist",
  },
];

export class NewPlasmidModal extends MolBioModal {
  private onChoice: (choice: StartWithSequenceChoice) => void;
  private currentSection: "primary" | "imports";

  constructor(
    app: App,
    onChoice: (choice: StartWithSequenceChoice) => void,
    private readonly options: { initialSection?: "primary" | "imports"; fromEntry?: boolean } = {},
  ) {
    super(app, { title: "Start with a sequence", size: "sm" });
    this.onChoice = onChoice;
    this.currentSection = options.initialSection ?? "primary";
  }

  onOpen() {
    super.onOpen();
    this.renderSection(this.currentSection, true);
  }

  private renderSection(
    section: "primary" | "imports",
    initialRender = false,
    returnFocusSelector?: string,
  ): void {
    this.currentSection = section;
    const { contentEl } = this;
    this.titleEl.setText(section === "imports" ? "Import a sequence" : "Start with a sequence");
    this.modalEl
      ?.querySelectorAll(":scope > .molbio-new-plasmid-footer")
      .forEach((footer) => footer.remove());
    contentEl.empty();
    contentEl.addClass("molbio-new-plasmid-modal");
    contentEl.toggleClass("molbio-new-plasmid-modal--imports", section === "imports");
    if (this.options.fromEntry) {
      contentEl.createEl("p", { cls: "molbio-new-plasmid-lede", text: "The result will be linked to this entry." });
    }
    const optionsById = new Map(START_WITH_SEQUENCE_OPTIONS.map((option) => [option.id, option]));
    const importOptions: StartWithSequenceChoice[] = ["fasta", "genbank", "ab1", "accession"];
    if (!this.options.fromEntry) importOptions.unshift("files");
    const primaryGroups: StartWithSequenceGroup[] = [
      { heading: "Paste DNA", optionIds: ["create-circular", "create-linear"] },
      { heading: "Import", optionIds: importOptions },
      { heading: "Plan", optionIds: ["length-circular", "length-linear"] },
    ];
    const importGroups: StartWithSequenceGroup[] = [
      { optionIds: importOptions },
    ];
    const groups = section === "imports" ? importGroups : primaryGroups;

    const list = contentEl.createDiv({ cls: "molbio-new-plasmid-list" });
    const routeButtons: HTMLElement[] = [];

    const renderOption = (
      parent: HTMLElement,
      opt: StartWithSequenceOption,
      showMeta = section !== "imports" && !opt.id.startsWith("create-"),
    ): HTMLElement => {
      const card = parent.createEl("button", {
        cls: "molbio-new-plasmid-route molbio-new-plasmid-card",
        attr: {
          type: "button",
          "data-molbio-route-text": `${opt.title}: ${opt.desc}`,
          "data-molbio-start-choice": opt.id,
        },
      });
      const iconWell = card.createSpan({
        cls: "molbio-new-plasmid-card-icon-well",
        attr: { "aria-hidden": "true" },
      });
      const iconEl = iconWell.createSpan({ cls: "molbio-new-plasmid-card-icon" });
      setIcon(iconEl, opt.icon);
      const text = card.createDiv({ cls: "molbio-new-plasmid-card-text" });
      text.createEl("strong", { text: opt.title });
      text.createEl("small", { text: opt.desc });
      if (showMeta) {
        text.createEl("span", { cls: "molbio-new-plasmid-card-meta", text: opt.meta });
      }
      card.addEventListener("click", () => {
        this.closeNow();
        this.onChoice(opt.id);
      });
      routeButtons.push(card);
      return card;
    };

    for (const group of groups) {
      const section = list.createDiv({ cls: "molbio-new-plasmid-section" });
      if (group.heading) section.createEl("h3", { cls: "molbio-new-plasmid-section-title", text: group.heading });
      const groupList = section.createDiv({ cls: "molbio-new-plasmid-grid molbio-new-plasmid-route-list" });
      for (const optionId of group.optionIds) {
        const option = optionsById.get(optionId);
        if (option) renderOption(groupList, option, optionId === "length-linear");
      }
    }

    if (section === "primary" && !this.options.fromEntry) {
      const more = list.createEl("details", {
        cls: "molbio-new-plasmid-secondary-disclosure",
      });
      const summary = more.createEl("summary", {
        cls: "molbio-new-plasmid-secondary-summary",
      });
      summary.createSpan({ text: "More ways to start" });
      summary.createEl("small", {
        text: "Try a sample or browse existing work",
      });
      const secondary = more.createDiv({ cls: "molbio-new-plasmid-secondary-groups" });
      const secondaryGroups: StartWithSequenceGroup[] = [
        { heading: "Try an example", optionIds: ["samples"] },
        { heading: "Existing work", optionIds: ["library"] },
      ];
      for (const group of secondaryGroups) {
        const secondarySection = secondary.createDiv({ cls: "molbio-new-plasmid-section" });
        secondarySection.createEl("h3", {
          cls: "molbio-new-plasmid-section-title",
          text: group.heading,
        });
        const groupList = secondarySection.createDiv({
          cls: "molbio-new-plasmid-grid molbio-new-plasmid-route-list",
        });
        for (const optionId of group.optionIds) {
          const option = optionsById.get(optionId);
          if (option) renderOption(groupList, option);
        }
      }
    }

    // Arrow-key navigation follows the visible route order without changing layout.
    const onArrowNav = (e: KeyboardEvent) => {
      const focused = document.activeElement as HTMLElement;
      const visibleRoutes = routeButtons.filter((button) => button.offsetParent !== null);
      const idx = visibleRoutes.indexOf(focused);
      if (idx === -1) return;

      let next = -1;
      if (e.key === "ArrowRight" || e.key === "ArrowDown") {
        next = (idx + 1) % visibleRoutes.length;
      } else if (e.key === "ArrowLeft" || e.key === "ArrowUp") {
        next = (idx - 1 + visibleRoutes.length) % visibleRoutes.length;
      }

      if (next !== -1) {
        e.preventDefault();
        visibleRoutes[next].focus();
      }
    };
    list.addEventListener("keydown", onArrowNav);

    const footer = contentEl.createDiv({ cls: "molbio-new-plasmid-footer" });
    if (section === "imports") {
      const back = footer.createEl("button", {
        cls: "molbio-new-plasmid-back",
        attr: { type: "button" },
      });
      const backIcon = back.createSpan({
        cls: "molbio-new-plasmid-back-icon",
        attr: { "aria-hidden": "true" },
      });
      setIcon(backIcon, "arrow-left");
      back.createSpan({ text: "Back to start" });
      back.addEventListener("click", () => {
        this.renderSection(
          "primary",
          false,
          "[data-molbio-start-choice='genbank']",
        );
        this.announce("Returned to sequence start options.");
      });
    }
    const cancel = footer.createEl("button", {
      text: "Cancel",
      cls: "molbio-new-plasmid-cancel",
      attr: { type: "button" },
    });
    cancel.addEventListener("click", () => this.close());
    this.dockFooterToFrame(footer);
    // Keep the top edge still when "More ways to start" expands or the
    // import step swaps in; docking publishes the footer's content insets.
    anchorModalTop(this, { reset: initialRender });

    const focusSelector = returnFocusSelector
      ?? (section === "imports"
        ? `[data-molbio-start-choice='${importOptions[0]}']`
        : "[data-molbio-start-choice='create-circular']");
    const focusTarget = contentEl.querySelector<HTMLElement>(focusSelector);
    if (initialRender) {
      this.focusInitialControl(focusTarget);
    } else {
      this.focusWorkflowTransition(contentEl, [focusSelector]);
    }
  }

  onClose() {
    this.modalEl
      ?.querySelectorAll(":scope > .molbio-new-plasmid-footer")
      .forEach((footer) => footer.remove());
    this.contentEl.empty();
    super.onClose();
  }
}
