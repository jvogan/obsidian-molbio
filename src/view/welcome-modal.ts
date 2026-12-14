/** First-run and returning-user launch surface. */

import { App, setIcon } from "obsidian";
import { MolBioModal } from "./molbio-modal";
import { SamplePlasmidPickerModal } from "./sample-plasmid-picker-modal";
import { openGlossaryModal } from "./glossary-modal";
import { dispatchCommand } from "./modal-footer-actions";
import { notify } from "../util/notify";
import { isMacOS } from "../util/platform";
import { anchorModalTop, publishContentInsets } from "./modal-layout-stability";
import { formatChord, resolveEffectiveHotkeys, type LiveCommand, type LiveHotkey } from "./shortcuts-registry";
import { HOME_PLASMID_WORKFLOWS } from "./home-model";
import { SAMPLE_EXAMPLE_FILENAMES } from "../sample-notebook-notes";
import { generatedFolder } from "../molbio-folders";

// ────────────────────────────────────────────────────────────────────────────
// Platform-aware key formatting (local copy — keeps welcome-modal free of a
// hard dep on shortcuts-modal so dynamic import can break the cycle).
// ────────────────────────────────────────────────────────────────────────────

function formatModKey(): string {
  return isMacOS() ? "⌘" : "Ctrl";
}

export function boundCommandChord(app: App, shortId: string): string | null {
  const runtime = app as unknown as {
    commands?: { commands?: Record<string, LiveCommand> };
    hotkeyManager?: { customKeys?: Record<string, LiveHotkey[]> };
  };
  if (!runtime.hotkeyManager) return null;
  const command = runtime.commands?.commands?.[`molbio:${shortId}`];
  if (!command) return null;
  const hotkey = resolveEffectiveHotkeys(command, runtime.hotkeyManager.customKeys)[0];
  return hotkey ? formatChord(hotkey).replace(/\bMod\b/g, formatModKey()) : null;
}

async function openMolBioHotkeys(app: App): Promise<void> {
  const { openHotkeySettings } = await import("./shortcuts-modal");
  if (!openHotkeySettings(app, "MolBio")) {
    notify.warn('Open Settings → Hotkeys and search "MolBio".');
  }
}

/**
 * Run a MolBio command by short id: try the canonical `molbio:` prefix first,
 * then the bare id. Returns true if the command fired.
 */
function runMolBioCommand(app: App, shortId: string): boolean {
  const commands = (app as unknown as {
    commands?: { executeCommandById?: (id: string) => boolean };
  }).commands;
  return (
    commands?.executeCommandById?.(`molbio:${shortId}`)
    ?? commands?.executeCommandById?.(shortId)
    ?? false
  );
}

let groupLabelCount = 0;

/** Name `group` by `label`'s text through aria-labelledby, which shows no hover tooltip. */
function labelGroup(group: HTMLElement, label: HTMLElement): void {
  label.id = `molbio-welcome-group-${++groupLabelCount}`;
  group.setAttribute("aria-labelledby", label.id);
}

// ────────────────────────────────────────────────────────────────────────────
// Types
// ────────────────────────────────────────────────────────────────────────────

export interface WelcomeModalOptions {
  app: App;
  onCreateSample: () => void;
  sampleInstalled?: boolean;
  onCreateNew: () => void;
  onOpenNotebookHome?: () => void;
  /** Optional: open the keyboard shortcuts modal. Wired by the host so the
   * welcome screen can offer a one-click chip rather than instruct users to
   * recall the command from the palette. */
  onKeyboardShortcuts?: () => void;
  /** Optional: open the all-actions grid modal. Wired by the host so the
   * welcome screen exposes the 5-stage workflow discovery surface as a
   * one-click chip instead of forcing new users to find it via Cmd+P. */
  onShowAllActions?: () => void;
  /** Optional: open the plasmid library modal. Wired by the host so the
   * welcome screen can swap "Create sample plasmid" for "Open plasmid
   * library" when the vault is non-empty. */
  onOpenLibrary?: () => void;
  /**
   * Optional: open the operations-list modal (the catalogue of programmatic
   * entry points for MCP clients and user scripts). Wired by the host so power
   * users can connect clients to MolBio operations from the first launch. The
   * chip renders only when this handler is provided.
   */
  onAgentIntegration?: () => void;
  /** Count of scoped plasmid notes already in the vault. */
  vaultPlasmidCount?: number;
  /** Count of all scoped notes in Notebook's MolBio notes tab. */
  vaultNoteCount?: number;
  /** Count of notebook entries, used only when vaultNoteCount is absent. */
  vaultEntryCount?: number;
  /** True once the user has dismissed or acted on Welcome. */
  firstRunComplete?: boolean;
  /**
   * A plasmid that has bases, by display name. With `onRunWorkflow`, Welcome
   * offers Home's workflows on it, one click each.
   */
  workflowPlasmid?: { name: string };
  /** Open the workflow plasmid in the Workbench and run `commandId` on it. */
  onRunWorkflow?: (commandId: string, label: string) => void;
  /**
   * Current HTTP bridge port (from `settings.httpBridgePort`). When > 0 the
   * "Agent integration" chip is rendered behind the More disclosure; when
   * omitted or 0 it stays hidden so first-run users do not see power-user
   * surfaces up front.
   */
  httpBridgePort?: number;
  onComplete?: () => void;
  /** Called after Welcome closes by Close, Escape or the window control, not by one of its actions. */
  onDismiss?: () => void;
}

interface WelcomeCard {
  icon: string;
  title: string;
  desc: string;
  primary?: boolean;
  onClick: () => void;
}

// ────────────────────────────────────────────────────────────────────────────
// Modal
// ────────────────────────────────────────────────────────────────────────────

/**
 * Single-instance guard. The welcome modal is opened both by first-run logic
 * and the "Help / Show welcome screen" command. Rapid re-invocations (or
 * programmatic refocus during onOpen) can otherwise stack two modals. We
 * track the live instance at module scope and refuse to construct a second.
 */
let activeWelcomeModal: WelcomeModal | null = null;

export class WelcomeModal extends MolBioModal {
  private readonly welcomeOpts: WelcomeModalOptions;
  private completed = false;
  private handedOff = false;
  private footerEl: HTMLElement | null = null;
  /** True when this construction was suppressed by the single-instance
   * guard. `open()` becomes a no-op and `close()` cannot touch the live
   * instance's state. */
  private suppressed = false;

  constructor(opts: WelcomeModalOptions) {
    super(opts.app, { title: "Welcome to MolBio" });
    this.welcomeOpts = opts;
    // Single-instance guard: if a welcome modal is already open, mark this
    // construction as suppressed. open() / close() will short-circuit so the
    // base class's a11y/inert wiring never runs for the suppressed instance
    // (it only runs in onOpen, which open() guards).
    const hasRenderedWelcomeModal =
      activeWelcomeModal &&
      !activeWelcomeModal.completed &&
      activeWelcomeModal.containerEl.isConnected &&
      activeWelcomeModal.contentEl.hasClass("molbio-welcome-modal") &&
      activeWelcomeModal.contentEl.closest(".modal-container");
    if (hasRenderedWelcomeModal) {
      this.suppressed = true;
    } else if (activeWelcomeModal) {
      activeWelcomeModal = null;
    }
  }

  open(): void {
    if (this.suppressed) return;
    activeWelcomeModal = this;
    super.open();
  }

  onOpen(): void {
    super.onOpen();
    const { contentEl } = this;
    this.footerEl?.remove();
    this.footerEl = null;
    contentEl.empty();
    contentEl.addClass("molbio-welcome-modal");

    // Nudge the native modal close button's top and right offset so it lines up
    // with the 16px body padding (by default it sits about 12px from the corner).
    // Guarded for headless test harnesses where modalEl may not include the close
    // button.
    const closeButtonEl = this.modalEl?.querySelector?.(
      ".modal-close-button",
    ) as HTMLElement | null;
    if (closeButtonEl) {
      closeButtonEl.classList.add("molbio-welcome-close-button");
    }

    // ── Tagline ────────────────────────────────────────────────────────────
    contentEl.createEl("p", {
      text: "Design plasmids, plan cloning, and keep research notes in Obsidian.",
      cls: "molbio-welcome-tagline",
    });

    // ── First-run vs returning banner ────────────────────────────────────
    // Banner above the card grid. A returning user with plasmids gets a "Welcome
    // back" line; otherwise a vault that already has MolBio notes gets a summary
    // line; a first run with an empty vault shows no banner, since the cards below
    // are the starting points. An undefined `firstRunComplete` counts as a first
    // run, so a brand-new user is never told "welcome back".
    const plasmidCount = this.welcomeOpts.vaultPlasmidCount ?? 0;
    const noteCount = this.welcomeOpts.vaultNoteCount ?? plasmidCount + (this.welcomeOpts.vaultEntryCount ?? 0);
    const hasVaultNotes = noteCount > 0;
    if (this.welcomeOpts.firstRunComplete === true && plasmidCount > 0) {
      // Plain muted line (no bar, no background): it already sits directly above
      // the action cards, so callout chrome is unnecessary.
      const returningBanner = contentEl.createEl("p", {
        cls: "molbio-welcome-returning-banner",
      });
      const libraryChord = boundCommandChord(this.app, "open-library");
      returningBanner.createSpan({ text: libraryChord
        ? "Welcome back. Open your plasmid library with "
        : "Welcome back. Open your plasmid library." });
      // Render the kbd chip and its trailing period as a single nowrap
      // inline-block so the kbd's baseline cannot open a gap between the chip and
      // the period (some themes otherwise show "⌘+Shift+L ." with a space before the
      // period).
      if (libraryChord) {
        const kbdWrap = returningBanner.createSpan({
          attr: { style: "white-space: nowrap;" },
        });
        kbdWrap.createEl("kbd", { cls: "molbio-welcome-returning-kbd", text: libraryChord });
        // Tighten the kbd and period seam without changing themed padding.
        // Match the surrounding text baseline.
        kbdWrap.createSpan({ cls: "molbio-welcome-returning-period", text: "." });
      }
    } else if (hasVaultNotes) {
      contentEl.createEl("p", {
        text: `Your vault has ${noteCount.toLocaleString()} MolBio note${noteCount === 1 ? "" : "s"}, including ${plasmidCount.toLocaleString()} plasmid${plasmidCount === 1 ? "" : "s"}. Choose an action to pick up existing work.`,
        cls: "molbio-welcome-first-run-banner",
      });
    }

    // ── Canonical first-run actions ─────────────────────────────────────────
    // Announce the card group as a list-like region so screen readers can name
    // the section before reading its buttons. Its name is hidden text, not an
    // aria-label, which Obsidian would show as a tooltip over every card.
    const gridEl = contentEl.createDiv({ cls: "molbio-welcome-grid", attr: { role: "group" } });
    labelGroup(gridEl, contentEl.createSpan({ cls: "molbio-sr-only", text: "Quick start" }));

    const exampleCount = SAMPLE_EXAMPLE_FILENAMES.length;
    const installSample: WelcomeCard = {
      icon: "flask-conical",
      title: "Install pUC19 + sample notes",
      desc: `Adds pUC19, a primer list (unless you already have Primers.md), and ${exampleCount} example notes to ${generatedFolder(this.app, "Samples")}.${hasVaultNotes ? " Your existing notes stay as they are." : ""}`,
      primary: true,
      onClick: () => {
        this.closeNow();
        this.welcomeOpts.onCreateSample();
      },
    };
    // Labels match the Workbench and Home entry points.
    const firstCard: WelcomeCard = plasmidCount > 0 && this.welcomeOpts.onOpenLibrary
      ? {
          icon: "library",
          title: "Open plasmid library",
          desc: `Browse, sort, or filter ${plasmidCount.toLocaleString()} plasmid note${plasmidCount === 1 ? "" : "s"}.`,
          primary: true,
          onClick: () => {
            this.closeNow();
            this.welcomeOpts.onOpenLibrary?.();
          },
        }
      : noteCount > 0 && this.welcomeOpts.onOpenNotebookHome
      ? {
          icon: "notebook-text",
          title: "Browse notebook",
          desc: `Browse ${noteCount.toLocaleString()} MolBio note${noteCount === 1 ? "" : "s"}.`,
          primary: true,
          onClick: () => {
            this.closeNow();
            this.welcomeOpts.onOpenNotebookHome?.();
          },
        }
      : installSample;

    const cards: WelcomeCard[] = [
      firstCard,
      ...(noteCount > 0 && this.welcomeOpts.onOpenNotebookHome && firstCard.title !== "Browse notebook"
        ? [{
            icon: "notebook-text",
            title: "Browse notebook",
            desc: `Browse ${noteCount.toLocaleString()} MolBio note${noteCount === 1 ? "" : "s"}.`,
            onClick: () => {
              this.closeNow();
              this.welcomeOpts.onOpenNotebookHome?.();
            },
          }] : []),
      {
        icon: "file-plus",
        title: "Start with a sequence",
        desc: "Paste DNA, import a FASTA, GenBank or AB1 file, or fetch a sequence by accession.",
        primary: false,
        onClick: () => {
          this.closeNow();
          this.welcomeOpts.onCreateNew();
        },
      },
      {
        // Notebook-first path: needs no sequence. Runs the same command as
        // "Notebook: New entry…" so both launchers open one dialog.
        icon: "notebook-pen",
        title: "New notebook entry",
        desc: "Write a notebook entry from a template, such as an experiment or protocol.",
        primary: false,
        onClick: () => {
          this.closeNow();
          dispatchCommand(this.app, "new-notebook-entry", "New entry");
        },
      },
    ];

    for (const card of cards) {
      const cardEl = gridEl.createEl("button", {
        cls: [
          "molbio-welcome-card",
          card.primary ? "molbio-welcome-card--primary" : "",
        ].filter(Boolean).join(" "),
        attr: { type: "button" },
      });

      // Card text already provides the accessible name; mark the icon
      // decorative so screen readers don't double-announce.
      const iconWrap = cardEl.createSpan({
        cls: "molbio-welcome-card-icon",
        attr: { "aria-hidden": "true" },
      });
      setIcon(iconWrap, card.icon);

      const textWrap = cardEl.createDiv({ cls: "molbio-welcome-card-text" });
      if (card.primary) {
        // Recommended badge: the primary card's status is labelled in text instead of
        // implied by an accent border alone (users read an accent border as "already
        // selected"). Both cards share one hairline border (styles.css
        // `.molbio-welcome-card`), and the accent border color is reserved for
        // :hover/:focus-visible on either card. The pill has role="status" so screen
        // reader users hear "Recommended" alongside the card title. It is the first
        // item of the text column, so a narrow modal stacks it above the title
        // instead of drawing it over it.
        textWrap.createSpan({
          text: "Recommended",
          cls: "molbio-welcome-recommended-badge",
          attr: { role: "status" },
        });
      }
      textWrap.createEl("strong", { text: card.title });
      textWrap.createEl("small", { text: card.desc });

      cardEl.addEventListener("click", card.onClick);
    }

    // Home's plasmid workflows, one click each, under the same names and in
    // the same order. They act on the plasmid Home names, so they show only
    // when the vault has one: an empty vault keeps the sample install as the
    // one focal action.
    const workflowPlasmid = this.welcomeOpts.workflowPlasmid;
    const runWorkflow = this.welcomeOpts.onRunWorkflow;
    const workflowCommandIds = new Set<string>();
    if (workflowPlasmid && runWorkflow) {
      const workflowsEl = contentEl.createDiv({ cls: "molbio-welcome-workflows", attr: { role: "group" } });
      labelGroup(workflowsEl, workflowsEl.createEl("p", {
        cls: "molbio-welcome-secondary-label molbio-welcome-workflows-label",
        text: `Workflows for ${workflowPlasmid.name}`,
      }));
      const row = workflowsEl.createDiv({ cls: "molbio-welcome-workflow-row" });
      // Sharing is not a workflow on this plasmid, and the Sanger builder has its
      // own row: both stay under More actions.
      for (const workflow of HOME_PLASMID_WORKFLOWS.filter((item) => item.commandId !== "export-ro-crate-package" && item.commandId !== "open-msa-builder")) {
        workflowCommandIds.add(workflow.commandId);
        const button = row.createEl("button", {
          cls: "molbio-welcome-workflow",
          attr: {
            type: "button",
            "aria-label": `${workflow.label} on ${workflowPlasmid.name}`,
            "data-welcome-workflow": workflow.commandId,
          },
        });
        setIcon(button.createSpan({ cls: "molbio-welcome-workflow-icon", attr: { "aria-hidden": "true" } }), workflow.icon);
        button.createSpan({ cls: "molbio-welcome-workflow-label", text: workflow.label });
        button.addEventListener("click", () => {
          this.closeNow();
          runWorkflow(workflow.commandId, workflow.label);
        });
      }
    }

    // ── Secondary routes (returning users only) ────────────────────────────
    // On a true first run (`firstRunComplete !== true`) the secondary chips and the
    // "More actions" disclosure are hidden, so a brand-new user sees only the
    // title, the action cards and the footer rather than a dozen choices.
    // Returning users (`firstRunComplete === true`) get the full surface. An
    // undefined value (older host path, tests) is treated as a first run so a
    // brand-new user is never over-exposed.
    const showSecondarySurfaces = this.welcomeOpts.firstRunComplete === true;
    const showSampleInstallChip = firstCard !== installSample && !this.welcomeOpts.sampleInstalled;

    if (showSecondarySurfaces || showSampleInstallChip) {
    contentEl.createEl("hr", { cls: "molbio-welcome-divider" });

    const secondaryWrap = contentEl.createDiv({ cls: "molbio-welcome-secondary" });

    // Every chip sits behind More actions, so the main view shows only the cards,
    // the workflows, More actions and Close; the New-sequence dialog is the "Start
    // with a sequence" card.
    interface ChipItem {
      icon: string;
      label: string;
      labelHTML?: { kbd?: string };
      onClick: () => void;
    }
    const moreChips: ChipItem[] = [];

    // Sample picker: labelled as the alternate-sample path so it is not mistaken
    // for the primary install action.
    moreChips.push({
      icon: "library",
      label: "Pick a different sample plasmid…",
      onClick: () => {
        this.closeNow();
        new SamplePlasmidPickerModal(this.welcomeOpts.app).open();
      },
    });

    // Show the shortcut hint only when Obsidian reports a live binding.
    if (this.welcomeOpts.onKeyboardShortcuts) {
      const chord = boundCommandChord(this.app, "show-shortcuts");
      moreChips.push({
        icon: "keyboard",
        label: "Help",
        ...(chord ? { labelHTML: { kbd: chord } } : {}),
        onClick: () => {
          // Help is a modal. Let Welcome finish its initial Home handoff underneath it.
          super.closeNow();
          this.welcomeOpts.onKeyboardShortcuts?.();
        },
      });
      if (!chord) moreChips.push({
        icon: "keyboard",
        label: "Set hotkeys",
        onClick: () => { void openMolBioHotkeys(this.app); },
      });
    }

    // Browse-all-actions chip: opens the AllActionsModal workflow grid, so new
    // users can see the breadth of the plugin without knowing the command
    // palette.
    if (this.welcomeOpts.onShowAllActions) {
      moreChips.push({
        icon: "layout-grid",
        label: "Browse all actions",
        onClick: () => {
          this.closeNow();
          this.welcomeOpts.onShowAllActions?.();
        },
      });
    }

    if (this.welcomeOpts.onOpenNotebookHome && !cards.some((card) => card.title === "Browse notebook")) {
      moreChips.push({
        icon: "book-open",
        label: "Browse notebook",
        onClick: () => {
          this.closeNow();
          this.welcomeOpts.onOpenNotebookHome?.();
        },
      });
    }

    // Agent-integration chip: a power-user surface (HTTP bridge + MCP), shown
    // behind the More disclosure so first-run users are not asked to choose
    // between it and the primary discovery chips. Rendered when the host wired
    // the handler AND httpBridgePort is either > 0 (port configured) or undefined
    // (callers that omit the prop keep the chip reachable).
    const portValue = this.welcomeOpts.httpBridgePort;
    const shouldRenderAgentChip =
      typeof this.welcomeOpts.onAgentIntegration === "function" &&
      (portValue === undefined || portValue > 0);
    if (shouldRenderAgentChip) {
      moreChips.push({
        icon: "terminal-square",
        label: "Agent integration",
        onClick: () => {
          this.closeNow();
          this.welcomeOpts.onAgentIntegration?.();
        },
      });
    }

    // Glossary chip: a reference surface, lower priority than the discovery chips
    // above.
    moreChips.push({
      icon: "book-marked",
      label: "Glossary",
      onClick: () => {
        // Leave the welcome modal open and let the
        // glossary stack on top so the user keeps their place. The glossary
        // modal handles its own focus/escape; on close, focus returns to
        // the welcome modal naturally.
        openGlossaryModal(this.welcomeOpts.app);
      },
    });

    const renderChip = (parent: HTMLElement, item: ChipItem): void => {
      const chipBtn = parent.createEl("button", {
        cls: "molbio-welcome-chip",
        attr: { type: "button" },
      });
      const chipIcon = chipBtn.createSpan({
        cls: "molbio-welcome-chip-icon",
        attr: { "aria-hidden": "true" },
      });
      setIcon(chipIcon, item.icon);
      const labelSpan = chipBtn.createSpan({
        cls: "molbio-welcome-chip-label",
        text: item.label,
      });
      if (item.labelHTML?.kbd) {
        labelSpan.createSpan({ text: " " });
        labelSpan.createEl("kbd", {
          text: item.labelHTML.kbd,
          cls: "molbio-welcome-chip-kbd",
        });
      }
      chipBtn.addEventListener("click", item.onClick);
    };

    // ── Capability list (data) ──────────────────────────────────────────
    // Each row launches the matching command via `app.commands.executeCommandById`.
    // The label is the descriptive hint; the `Try it` button is the action, so
    // screen readers still announce the descriptive text on focus.
    interface Capability {
      label: string;
      commandId: string;
      commandName: string;
    }
    const capabilities: Capability[] = [
      // One row per destination: what it does, then, in brackets, the name
      // the action has on Home, the Workbench and the palette.
      {
        label: "Cut a plasmid and see its fragments (restriction digest)",
        commandId: "simulate-digest",
        commandName: "Digest: Restriction digest…",
      },
      {
        label: "Pick a primer pair for a feature or range (design primers)",
        commandId: "design-primers",
        commandName: "Cloning: Design primers…",
      },
      {
        label: "Amplify a region and preview the product (PCR)",
        commandId: "simulate-pcr",
        commandName: "Cloning: PCR…",
      },
      {
        label: "Join fragments that overlap (Gibson assembly)",
        commandId: "gibson-assembly",
        commandName: "Cloning: Gibson assembly…",
      },
      {
        label: "Compare Gibson, Golden Gate and ligation (build a construct)",
        commandId: "open-cloning-workbench",
        commandName: "Cloning: Build a construct",
      },
      {
        label: "Verify a construct with a Sanger trace (AB1)",
        commandId: "import-ab1",
        commandName: "Import: Sanger trace (AB1)…",
      },
      {
        label: "Compare two sequences (pairwise alignment)",
        commandId: "align-sequences",
        commandName: "Analyze: Pairwise alignment…",
      },
      {
        label: "Align several DNA or protein sequences (multiple-sequence alignment, MSA)",
        commandId: "multi-sequence-alignment",
        commandName: "MSA: Align sequences…",
      },
      {
        label: "Check Sanger reads against a template (Sanger MSA builder)",
        commandId: "open-msa-builder",
        commandName: "Analyze: Build Sanger MSA…",
      },
      {
        label: "Find and label features automatically (auto-annotate)",
        commandId: "auto-annotate",
        commandName: "Sequence: Auto-annotate…",
      },
      {
        label: "Put notes, maps and primers in one folder (share project package)",
        commandId: "export-ro-crate-package",
        commandName: "Export: Share project package…",
      },
    ];
    // One "More actions" disclosure reveals both the chip group (agent
    // integration, glossary, ...) and the capability list, so there is a single
    // expand point instead of two.
    const moreDetails = secondaryWrap.createEl("details", {
      cls: "molbio-welcome-capabilities molbio-welcome-more-actions",
    });
    moreDetails.createEl("summary", {
      text: "More actions",
      cls: "molbio-welcome-more-summary",
    });
    // Ghost border matching the sibling chip dimensions so the disclosure
    // trigger scans as a peer affordance to the visible chip row above it.

    const visibleChips = showSecondarySurfaces ? moreChips : [];
    if (showSampleInstallChip) {
      visibleChips.unshift({ icon: installSample.icon, label: installSample.title, onClick: installSample.onClick });
    }
    if (visibleChips.length > 0) {
      const moreInner = moreDetails.createDiv({
        cls: "molbio-welcome-more-inner",
      });
      for (const item of visibleChips) {
        renderChip(moreInner, item);
      }
    }

    if (showSecondarySurfaces) {
    const capList = moreDetails.createEl("ul");
    // The workflow row above already runs these in one click.
    for (const cap of capabilities.filter((item) => !workflowCommandIds.has(item.commandId))) {
      const li = capList.createEl("li", { cls: "molbio-welcome-capability" });
      li.createSpan({
        text: cap.label,
        cls: "molbio-welcome-capability-label",
      });
      const tryBtn = li.createEl("button", {
        text: "Try it",
        cls: "molbio-welcome-capability-try",
        attr: { type: "button", "aria-label": `Try it: ${cap.commandName}` },
      });
      tryBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        const fired = runMolBioCommand(this.welcomeOpts.app, cap.commandId);
        if (!fired) {
          notify.warn(`Open a plasmid note first, then run "${cap.commandName}".`);
          return;
        }
        this.closeNow();
      });
    }

    const powerHint = moreDetails.createDiv({ cls: "molbio-welcome-power-hint" });
    powerHint.createEl("p", {
      text:
        "Power users can connect Claude Code, Codex, or local scripts through the HTTP bridge and MCP server.",
    });
    const powerBtn = powerHint.createEl("button", {
      text: "Open setup",
      cls: "molbio-welcome-power-btn",
      attr: { type: "button" },
    });
    powerBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      this.closeNow();
      if (typeof this.welcomeOpts.onAgentIntegration === "function") {
        this.welcomeOpts.onAgentIntegration();
        return;
      }
      const fired = runMolBioCommand(this.welcomeOpts.app, "open-operations-list");
      if (!fired) {
        notify.warn("Could not open agent setup. Open Settings, then MolBio, Advanced, Connect an agent.");
      }
    });
    }
    moreDetails.addEventListener("toggle", () => {
      if (!moreDetails.open) return;
      window.requestAnimationFrame(() => {
        moreDetails.scrollIntoView({ block: "nearest" });
      });
    });
    }

    // ── Footer ─────────────────────────────────────────────────────────────
    // Keep Close in the docked footer while the routes scroll.
    const footerEl = contentEl.createDiv({ cls: "molbio-welcome-modal-footer" });
    this.footerEl = footerEl;
    if (!showSecondarySurfaces) {
      const helpBtn = footerEl.createEl("button", { text: "Help", attr: { type: "button" } });
      helpBtn.addEventListener("click", () => {
        super.closeNow();
        dispatchCommand(this.app, "show-shortcuts", "Help");
      });
    }
    const homeBtn = footerEl.createEl("button", { text: "Open Home", attr: { type: "button" } });
    homeBtn.addEventListener("click", () => {
      this.closeNow();
      dispatchCommand(this.app, "open-home", "Home");
    });
    const closeBtn = footerEl.createEl("button", {
      text: "Close",
      // molbio-modal-footer-close: the shared ghost Close, at the right.
      cls: "molbio-welcome-modal-close molbio-modal-footer-close",
      attr: { type: "button" },
    });
    closeBtn.addEventListener("click", () => this.close());
    // Keep dismissal visible when a returning
    // user's extra routes make the dialog scroll at short window heights.
    // A footer inside `.modal-content` can be half-clipped before the user
    // has scrolled; docking reserves a real frame band instead.
    this.dockFooterToFrame(footerEl);
    // Align the docked band with the card column, and keep the dialog's top edge
    // still when "More actions" expands.
    publishContentInsets(this);
    anchorModalTop(this, { reset: true });
    window.requestAnimationFrame(() => {
      if (contentEl.isConnected) gridEl.querySelector<HTMLButtonElement>(".molbio-welcome-card--primary")?.focus({ preventScroll: true });
    });
  }

  protected closeNow(): void {
    this.handedOff = true;
    super.closeNow();
  }

  onClose(): void {
    // Release the singleton first, on every path. The `=== this` guard makes this
    // a safe no-op for suppressed instances (they never set the slot in open()),
    // and a normal close always frees the slot even if the rest of onClose
    // throws.
    if (activeWelcomeModal === this) {
      activeWelcomeModal = null;
    }
    if (this.suppressed) return;
    const dismissed = !this.completed && !this.handedOff;
    if (!this.completed) {
      this.completed = true;
      this.welcomeOpts.onComplete?.();
    }
    this.footerEl?.remove();
    this.footerEl = null;
    this.contentEl.empty();
    super.onClose();
    if (dismissed) this.welcomeOpts.onDismiss?.();
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Test-only helpers (read-only access to the module-scoped singleton). Not
// imported by any production caller; they let tests assert the open/close
// lifecycle without monkey-patching internals.
// ────────────────────────────────────────────────────────────────────────────
export function __getActiveWelcomeModalForTests(): WelcomeModal | null {
  return activeWelcomeModal;
}
