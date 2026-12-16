import { localFilePath } from "../util/local-file-path";
import { homedir } from "os";
import { stat } from "fs/promises";
import { renderModalFooter } from "./modal-footer-actions";
// @ts-expect-error TS5097 -- direct Node test imports use the explicit TypeScript path.
import { localDateTimeStamp } from "../util/local-date.ts";
/**
 * module-manager-modal.ts - UI for trusted local MolBio modules.
 */

import { setIcon } from "obsidian";
import type { App, Scope } from "obsidian";
import { openReceiptFile } from "./molecular-workbench-navigation";
import {
  LOCAL_MODULE_FORMATS,
  LOCAL_MODULE_INPUT_MODES,
  LOCAL_MODULE_KINDS,
  LOCAL_MODULE_OUTPUT_MODES,
  LOCAL_MODULE_TOOL_CLASSES,
  approveLocalModuleAgentDraft,
  buildModuleHealthCheck,
  clearLocalModuleAgentApproval,
  createLocalModuleRunScope,
  findCurrentLocalModuleAgentDraft,
  getLocalModuleVaultRoot,
  getLocalModuleAgentDraftReview,
  probeLocalModuleCommand,
  buildModuleAgentPrompt,
  builtinModuleRecipeConfigs,
  isLocalModuleAgentExposed,
  isLocalModuleLocallyApproved,
  localModuleAgentDraftReviewTicket,
  localModuleApprovalReadiness,
  localModuleApprovalReadinessAsync,
  localModuleConfigSnapshotKey,
  localModuleConfigSecurityDigest,
  localModuleReportAttestation,
  mergeMissingModuleRecipeDrafts,
  moduleRecipeCatalog,
  normalizeLocalModuleConfig,
  recordLocalModuleApprovalEvidence,
  replaceCurrentLocalModuleAgentDraft,
  revokeLocalModuleExecutionApproval,
  stageImportedLocalModuleConfig,
  runLocalModuleCommand,
  validateLocalModuleConfig,
  type LocalModuleAgentDraftReviewTicket,
  type LocalModuleConfig,
  type LocalModuleKind,
  type LocalModuleFormat,
  type LocalModuleToolClass,
  type LocalModuleInputMode,
  type LocalModuleOutputMode,
  type LocalModuleRunScope,
  type ModuleRecipe,
} from "../modules/local-modules";
import {
  buildLocalModuleFixture,
  validateLocalModuleFixtureOutput,
} from "../modules/module-fixtures";
import {
  assertGuideScanIndexSnapshotCurrent,
  captureGuideScanIndexSnapshot,
  createGuideScanReferenceConfig,
  GUIDESCAN_INDEX_COMPONENTS,
  GUIDESCAN_REFERENCE_ACCESSIONS,
  guideScanIndexFixtureEvidence,
  guideScanReferenceForConfig,
  type GuideScanReference,
  type GuideScanIndexSnapshot,
} from "../modules/guidescan2";
import { MOLBIO_REPORT_SOURCES, buildOperationReportNote } from "../plasmid/operation-report";
import { moduleHelperDefinition, moduleHelperPath, type ModuleHelperStatus } from "../modules/module-helpers";
import type { ModuleSetupCapability } from "../modules/module-recipes";
import { renderLocalBlastHits } from "../modules/module-run-results";
import { inspectModulePresetHelper, installModulePresetHelper } from "../modules/module-preset-helpers";
import {
  MODULE_SETUP_CAPABILITIES,
  checkChosenModuleTool,
  clearChangedProgramHistory, // share the program-history reset with guided setup.
  findModuleTool,
  guidedModuleConfig,
  guidedRecipesForCapability,
  inspectRecipeHelper,
  installRecipeHelper,
  moduleSetupHelperRoot,
  moduleSetupInstallCommands,
  moduleSetupInstallHint,
  moduleSetupPlatform,
  moduleSetupUnsupportedReason,
  type GuidedModuleRecipe,
  type ModuleInstallCommand,
  type ModuleSetupOptions,
  type ModuleToolCandidate,
} from "../modules/module-setup";
import {
  completeModuleReportOutput,
  describeCitation,
  fenceModuleOutput,
  lookupDoiWithModule,
  runModuleOnOpenPlasmid,
  saveLiteratureNote,
  saveModuleRunBesidePlasmid,
  type DoiLookup,
  type PlasmidModuleRun,
  msaBackendIdForModule,
} from "../modules/module-setup-workflows";
import { configuredReportFolder, ensureGeneratedOutputFolder, generatedOutputName } from "../vault-names";
import { createActionButton, setupAccessibleTablist, type AccessibleTablistController } from "./ui-utils";
import { MolBioModal } from "./molbio-modal";
import { confirmDialog, promptDialog } from "./modal-utils";
import { notify } from "../util/notify";

async function copyModuleText(text: string, label: string): Promise<void> {
  try {
    if (!navigator.clipboard?.writeText) {
      notify.copyFailed("no-api");
      return;
    }
    await navigator.clipboard.writeText(text);
    notify.copied(label);
  } catch {
    notify.copyFailed("manual");
  }
}

export interface ModuleManagerPlugin {
  app: App;
  settings: {
    moduleConfigs?: LocalModuleConfig[];
  };
  saveSettings: () => Promise<void>;
  updateSettingsCollections?: (changes: { moduleConfigs: LocalModuleConfig[] }) => Promise<void>;
}

/** Keep drafts private until their write succeeds. Older hosts only support saving live settings. */
async function saveModuleDrafts(plugin: ModuleManagerPlugin, moduleConfigs: LocalModuleConfig[]): Promise<void> {
  if (plugin.updateSettingsCollections) return plugin.updateSettingsCollections({ moduleConfigs });
  const previous = plugin.settings.moduleConfigs;
  plugin.settings.moduleConfigs = moduleConfigs;
  try {
    await plugin.saveSettings();
  } catch (error) {
    if (plugin.settings.moduleConfigs === moduleConfigs) plugin.settings.moduleConfigs = previous;
    throw error;
  }
}

/** The views of the manager. A person sees three tabs; the views under Available and Installed are chosen inside them. */
type ModuleManagerTab = "setup" | "installed" | "msa" | "recipes" | "analysis" | "drafts" | "agent" | "health";
type ModuleManagerTopTab = "available" | "installed" | "health";

type ModuleManagerRunPhase = "probe" | "fixture-test" | "guided-run";

interface ActiveModuleManagerRun {
  phase: ModuleManagerRunPhase;
  startedAt: number;
  controller: AbortController;
  cancelling: boolean;
}

/**
 * Presentation-only snapshot. It avoids repeatedly hashing/codesigning the
 * same adapter while cards re-render; every operation still asks
 * local-modules for a fresh authorization decision before execution.
 */
interface ModuleManagerDisplayStatus {
  snapshotKey: string;
  checkedAt: number;
  generation: number;
  validation: ReturnType<typeof validateLocalModuleConfig>;
  health: ReturnType<typeof buildModuleHealthCheck>;
  readiness: ReturnType<typeof localModuleApprovalReadiness>;
  locallyActive: boolean;
  agentExposed: boolean;
}

const MODULE_DISPLAY_STATUS_TTL_MS = 15_000;

interface ModuleManagerProbeOutcome {
  ok: boolean;
  message: string;
  errorCode?: string;
}

interface ModuleManagerTestOutcome {
  passed: boolean;
  message: string;
  errorCode?: string;
}

interface ModuleSetupFindState {
  wrapperWarning?: string;
  status: "finding" | "done";
  candidates: ModuleToolCandidate[];
  error?: string;
  /** Show the candidate list even when the configured path is among them. */
  showResults?: boolean;
}

interface ModuleSetupUseState {
  doi?: string;
  busy?: boolean;
  error?: string;
  lookup?: DoiLookup;
  run?: PlasmidModuleRun;
  savedPath?: string;
}

interface ModuleCardStatusParts {
  card: HTMLElement;
  statusBadge: HTMLElement;
  agentBadge: HTMLElement;
  statusMeta: HTMLElement;
  toggle: HTMLButtonElement;
}

/** Three tabs. Available holds Set up and Starter recipes; Installed holds the lists, filtered by kind or by approval; Health is alone. */
const MODULE_MANAGER_TABS: Array<{ id: ModuleManagerTopTab; label: string; desc: string }> = [
  { id: "available", label: "Available", desc: "Find, test and turn on a tool, or start from a recipe." },
  { id: "installed", label: "Installed", desc: "Every module you have added, and the drafts and approvals that wait on you." },
  { id: "health", label: "Health", desc: "Which modules are ready, missing or invalid." },
];

/** The filters of the Installed tab: kinds first, then the two approval states (a module that is installed is not thereby approved for agents). */
const MODULE_MANAGER_FILTERS: Array<{ id: ModuleManagerTab; label: string; desc: string }> = [
  { id: "installed", label: "All", desc: "Every module you have added." },
  { id: "msa", label: "Alignment", desc: "Modules that align sequences." },
  { id: "analysis", label: "Analysis", desc: "Modules that make reports and analyses." },
  { id: "drafts", label: "To review", desc: "Drafts that agents have sent for review." },
  { id: "agent", label: "For AI agents", desc: "Modules you have approved for agents to find and run." },
];

/**
 * A fixture's label names a real GenBank record ("EF442785.1 aph alignment"). The step reads "a sample
 * alignment"; the accession stays in the step's own sentence for a curious reader. Verification reports keep the label.
 */
function plainFixture(label: string): { plain: string; detail: string } {
  const match = /^([A-Z]{1,2}\d{5,8}\.\d+) (.+)$/.exec(label);
  if (!match) return { plain: label, detail: label };
  const plain = /alignment$/.test(match[2]) ? "a sample alignment"
    : /region$/.test(match[2]) ? "a sample sequence"
      : /protein excerpts$/.test(match[2]) ? "sample protein sequences"
        : `a sample (${match[2]})`;
  return { plain, detail: `${plain} (GenBank ${match[1]})` };
}

const RECIPES_SUMMARY = "Ready-made drafts of common tools. Each stays off until you review it.";

function moduleManagerTopTab(view: ModuleManagerTab): ModuleManagerTopTab {
  if (view === "setup" || view === "recipes") return "available";
  return view === "health" ? "health" : "installed";
}

function compactModuleText(value: string): string {
  return value
    .replace(/Module is disabled\. Enable it after reviewing the command path and output format\./g, "Disabled until enabled")
    .replace(/Command path should be absolute for reliable agent and MCP execution\./g, "Use absolute command path")
    .replace(/Module is disabled until explicitly enabled\./g, "Disabled")
    .replace(/\s*;\s*/g, "; ");
}

function moduleStatusLabel(status: ReturnType<typeof validateLocalModuleConfig>["securityStatus"]): string {
  if (status === "safe") return "Ready";
  if (status === "disabled") return "Off";
  if (status === "missing") return "Missing";
  return "Invalid";
}

/** A user or lifecycle cancellation is neutral: it neither approves nor revokes prior evidence. */
function isLocalModuleVerificationCancelled(result: { status?: string; errorCode?: string }): boolean {
  return result.status === "cancelled" || result.errorCode === "LOCAL_MODULE_CANCELLED";
}

/**
 * An observed current-contract failure disables execution and clears every
 * approval stage at or after the failed verification. A fixture failure keeps
 * a valid Probe; a Probe failure clears the whole chain. A cancellation and a
 * stale result never reach this path.
 */
function revokeFailedLocalModuleVerification(
  config: LocalModuleConfig,
  preserveProbeEvidence = false,
): LocalModuleConfig {
  return {
    ...config,
    enabled: false,
    agentEnabled: false,
    approval: config.approval
      ? {
        ...config.approval,
        probedAt: preserveProbeEvidence ? config.approval.probedAt : undefined,
        fixtureTestedAt: undefined,
        localApprovedAt: undefined,
        agentApprovedAt: undefined,
      }
      : undefined,
  };
}

function moduleApprovalReadinessLabel(
  readiness: ReturnType<typeof localModuleApprovalReadiness>,
  agentEnabled: boolean,
): string {
  const stages: Array<[string, boolean]> = [
    ["configured", readiness.configured],
    ["validated", readiness.validated],
    ["probed", readiness.probed],
    ["fixture-tested", readiness.fixtureTested],
    ["local-approved", readiness.localApproved],
  ];
  if (agentEnabled) stages.push(["agent-approved", readiness.agentApproved]);
  const firstMissing = stages.find(([, complete]) => !complete)?.[0];
  if (firstMissing) return `Pending: ${firstMissing}`;
  return agentEnabled ? "Complete: agent-approved" : "Complete: local-approved";
}

export class ModuleManagerModal extends MolBioModal {
  private readonly plugin: ModuleManagerPlugin;
  private activeTab: ModuleManagerTab = "installed";
  private selectedRecipeId: string | null = null;
  private armedDeleteId: string | null = null;
  private listEl!: HTMLElement;
  private introEl!: HTMLElement;
  /** The filters of the Installed tab: one row between the tabs and the list, empty on the other tabs. */
  private filtersEl!: HTMLElement;
  /** The modules whose "Command and settings" are open: a redraw after a run keeps them open. */
  private readonly openSettings = new Set<string>();
  /** The starter recipes whose "Command, input and output" are open: saving a draft redraws the cards and keeps them open. */
  private readonly openRecipeMore = new Set<string>();
  /** The tools whose "Advanced: command, arguments and environment" is open: a redraw (a saved edit, a finished check) keeps it open. */
  private readonly openAdvanced = new Set<string>();
  private bodyEl: HTMLElement | null = null;
  private bodyFit: ResizeObserver | null = null;
  /** While the More menu is open, Escape closes it, not the dialog. */
  private menuScope: Scope | null = null;
  private tabController: AccessibleTablistController<ModuleManagerTopTab> | null = null;
  /**
   * The manager owns its visible runs, but each task calls the local runner
   * without a custom runner scope. Its signal therefore flows into the
   * default plugin scope as well, preserving plugin-unload cancellation.
   */
  private moduleRunScope: LocalModuleRunScope = createLocalModuleRunScope();
  private readonly activeModuleRuns = new Map<string, ActiveModuleManagerRun>();
  private readonly runStatusEls = new Map<string, HTMLElement>();
  private readonly moduleDisplayStatus = new Map<string, ModuleManagerDisplayStatus>();
  private readonly pendingDisplayStatus = new Map<string, { snapshotKey: string; promise: Promise<ModuleManagerDisplayStatus | null> }>();
  private displayStatusGeneration = 0;
  private runElapsedTimer: number | null = null;
  private wasClosed = false;
  private readonly selectedDraftId?: string;
  private readonly setupOptions: ModuleSetupOptions;
  private readonly setupPathDrafts = new Map<string, string>();
  /** Recipes whose "other ways" fold is open, so a redraw keeps it open. */
  private readonly setupOthersOpen = new Set<string>();
  /** The control the person pressed before focus moved to a run's Cancel; focus returns there, never to a neighbour. */
  private focusOrigin: string | undefined;
  private setupCapability: ModuleSetupCapability = "alignment";
  private readonly setupToolChoice = new Map<ModuleSetupCapability, string>();
  private readonly setupFind = new Map<string, ModuleSetupFindState>();
  private readonly setupHelper = new Map<string, ModuleHelperStatus | "checking">();
  private readonly setupTestOutcome = new Map<string, ModuleManagerTestOutcome & { snapshotKey: string }>();
  private readonly setupTests = new Set<string>();
  private readonly setupUse = new Map<string, ModuleSetupUseState>();
  private setupBusy: string | null = null;

  constructor(
    app: App,
    plugin: ModuleManagerPlugin,
    options: { draftId?: string; setup?: ModuleSetupOptions; tab?: ModuleManagerTab } = {},
  ) {
    super(app, { title: "Modules", size: "lg" });
    this.plugin = plugin;
    this.selectedDraftId = options.draftId;
    this.setupOptions = options.setup ?? {};
    // A first visit starts with guided setup; returning users see their tools.
    this.activeTab = options.tab ?? ((plugin.settings.moduleConfigs ?? []).length === 0 ? "setup" : "installed");
    if (options.draftId) this.activeTab = "drafts";
  }

  onOpen(): void {
    super.onOpen();
    if (this.wasClosed) {
      // `onClose` may still be waiting for a stubborn contained child from a
      // previous session. A reopen gets a fresh owner and cannot inherit that
      // cancellation wave.
      this.moduleRunScope = createLocalModuleRunScope();
      this.wasClosed = false;
    }
    this.contentEl.empty();
    this.contentEl.addClass("molbio-module-manager-modal");

    const lede = this.contentEl.createEl("p", {
      cls: "molbio-modal-hint",
      text: "Modules run on this computer. Check each one before turning it on.",
    });
    lede.setAttribute("aria-live", "polite");

    // One row: the tabs, then New, Import and one More menu for the rest.
    const head = this.contentEl.createDiv({ cls: "molbio-module-head" });
    const tabs = head.createDiv({
      cls: "molbio-module-tabs",
    });
    const tabButtons: Array<{ id: ModuleManagerTopTab; button: HTMLButtonElement }> = [];
    for (const tab of MODULE_MANAGER_TABS) {
      const btn = tabs.createEl("button", {
        cls: "molbio-module-tab",
        text: tab.label,
        attr: {
          type: "button",
          "aria-description": tab.desc,
          "data-full-text": tab.desc,
        },
      });
      btn.toggleClass("is-active", moduleManagerTopTab(this.activeTab) === tab.id);
      tabButtons.push({ id: tab.id, button: btn });
    }
    this.tabController = setupAccessibleTablist(tabs, tabButtons, {
      activeId: moduleManagerTopTab(this.activeTab),
      ariaLabel: "MolBio module manager sections",
      onSelect: (id) => {
        // A tab opens on its first view; choosing the tab already shown leaves its filter or row as it is.
        if (moduleManagerTopTab(this.activeTab) === id) return;
        this.activeTab = id === "available" ? "setup" : id === "installed" ? "installed" : "health";
        this.render();
      },
    });

    // The title, this line, the tabs and the Installed filters stay put; only the body below them scrolls.
    this.filtersEl = this.contentEl.createDiv({ cls: "molbio-module-filters" });
    const body = this.contentEl.createDiv({ cls: "molbio-module-body" });
    this.bodyEl = body;
    const toolbar = head.createDiv({ cls: "molbio-module-toolbar" });
    this.actionButton(toolbar, "New", "file-plus", () => this.openConfigEditor(null));
    this.actionButton(toolbar, "Import", "upload", () => new ModuleImportModal(
      this.app,
      this.plugin,
      (id) => this.handleModuleConfigSaved(id),
    ).open());
    const more = toolbar.createEl("details", { cls: "molbio-module-more" });
    const summary = more.createEl("summary", { cls: "molbio-module-action", attr: { "aria-label": "More actions", "aria-haspopup": "menu" } });
    setIcon(summary.createSpan({ cls: "molbio-module-action-icon" }), "more-horizontal");
    summary.createSpan({ text: "More" });
    const menu = more.createDiv({ cls: "molbio-module-more-menu", attr: { role: "menu" } });
    this.actionButton(menu, "Add alignment templates (MSA)", "plus", () => void this.addMsaTemplates());
    this.actionButton(menu, "Add recipes", "plus", () => void this.addRecipeTemplates());
    this.actionButton(menu, "Prompt for an AI agent", "bot", () => new ModuleAgentPromptModal(this.app).open());
    this.actionButton(menu, "Copy the adapter prompt", "copy", () => void this.copyAgentPrompt());
    for (const item of Array.from(menu.children)) item.setAttribute("role", "menuitem");
    // A chosen item, Escape or a press outside closes the menu; Escape here leaves the dialog open.
    menu.addEventListener("click", () => { more.open = false; }, true);
    more.addEventListener("keydown", (ev) => {
      if (ev.key !== "Escape" || !more.open) return;
      ev.preventDefault();
      ev.stopPropagation();
      more.open = false;
      summary.focus();
    });
    this.contentEl.addEventListener("pointerdown", (ev) => {
      if (more.open && !more.contains(ev.target as Node)) more.open = false;
    });
    // Obsidian gives Escape to the dialog's scope first: while the menu is open a child scope takes it.
    more.addEventListener("toggle", () => {
      const keymap = (this.app as { keymap?: { pushScope(scope: Scope): void; popScope(scope: Scope): void } }).keymap;
      if (more.open && !this.menuScope && this.scope && keymap) {
        const ScopeClass = this.scope.constructor as new (parent: Scope) => Scope;
        const scope = new ScopeClass(this.scope);
        scope.register([], "Escape", () => {
          more.open = false;
          summary.focus();
          return false;
        });
        this.menuScope = scope;
        keymap.pushScope(scope);
      } else if (!more.open) {
        this.popMenuScope();
      }
    });

    this.introEl = body.createDiv({ cls: "molbio-module-intro" });
    this.listEl = body.createDiv({ cls: "molbio-module-list" });

    renderModalFooter(this.contentEl, this, {});

    this.render();
    this.bodyFit?.disconnect();
    const Observer = this.contentEl.ownerDocument?.defaultView?.ResizeObserver;
    this.bodyFit = Observer ? new Observer(() => this.fitBodyToRows()) : null;
    this.bodyFit?.observe(this.contentEl);
    this.bodyFit?.observe(this.listEl);
    this.bodyEl?.addEventListener("scroll", () => this.fitBodyToRows(), { passive: true });
  }

  private popMenuScope(): void {
    if (!this.menuScope) return;
    (this.app as { keymap?: { popScope(scope: Scope): void } }).keymap?.popScope(this.menuScope);
    this.menuScope = null;
  }

  /**
   * The body keeps all its room under the tabs; its foot fades while more rows lie below, so it does not stop
   * short between two cards and leave an empty band above the footer. Reads layout only.
   */
  private fitBodyToRows(): void {
    const body = this.bodyEl;
    if (!body?.isConnected) return;
    // Beside the choices the steps scroll in their own column (CSS), so the body has nothing below it.
    body.classList.toggle("is-faded", !this.setupSideBySide() && body.scrollTop + body.clientHeight < body.scrollHeight - 1);
  }

  /** In a wide dialog the Set up cards are a column and the chosen card's steps sit beside them, from the top, in a box that scrolls. */
  private setupSideBySide(): boolean {
    const cards = this.listEl?.querySelector(".molbio-module-setup-capabilities");
    const panel = this.listEl?.querySelector(".molbio-module-setup-panel");
    return !!cards && !!panel && Math.abs(panel.getBoundingClientRect().top - cards.getBoundingClientRect().top) < 2
      && panel.getBoundingClientRect().left > cards.getBoundingClientRect().left;
  }

  onClose(): void {
    // Invalidate continuations before aborting: a process which settles while
    // its tree is being terminated must never publish to a reopened manager.
    this.invalidateModalSession();
    this.wasClosed = true;
    this.popMenuScope();
    this.bodyFit?.disconnect();
    this.bodyFit = null;
    this.stopRunElapsedTicker();
    for (const run of this.activeModuleRuns.values()) run.controller.abort();
    this.activeModuleRuns.clear();
    this.setupPathDrafts.clear();
    this.setupTests.clear();
    for (const [id, state] of this.setupUse) {
      if (state.busy) this.setupUse.set(id, { ...state, busy: false });
    }
    // Obsidian's modal lifecycle is synchronous. `cancelAll` aborts every
    // tracked signal immediately; its returned promise only waits for bounded
    // process-tree cleanup and must not hold the close lifecycle open.
    void this.moduleRunScope.cancelAll();
    this.runStatusEls.clear();
    this.invalidateDisplayStatus();
    this.moduleDisplayStatus.clear();
    super.onClose();
  }

  private renderContents(): void {
    const top = moduleManagerTopTab(this.activeTab);
    this.tabController?.setActive(top);
    this.renderFilters(top);
    // A line is kept only where it states a fact the name does not (what a draft, a recipe or an approval means).
    this.introEl.empty();
    const intro = this.introText(this.activeTab);
    if (intro) this.introEl.createEl("p", { text: intro });

    this.runStatusEls.clear();
    this.listEl.empty();
    if (this.activeTab === "setup" || this.activeTab === "recipes") {
      this.renderSetup();
      return;
    }
    if (this.activeTab === "drafts") {
      this.renderAgentDrafts();
      return;
    }
    if (this.activeTab === "agent" && this.renderAgentExposureCheck()) return;
    const modules = this.modulesForTab();
    if (modules.length === 0) {
      this.renderEmpty();
      return;
    }
    for (const moduleConfig of modules) {
      this.renderModuleCard(moduleConfig);
    }
  }

  /** The Installed tab's filters: the kind of module, then the two approvals that wait on a person. Empty on the other tabs. */
  private renderFilters(top: ModuleManagerTopTab): void {
    this.filtersEl.empty();
    this.filtersEl.hidden = top !== "installed";
    if (top !== "installed") return;
    const group = this.filtersEl.createDiv({ cls: "molbio-module-filter-group", attr: { role: "group", "aria-label": "Show modules" } });
    const drafts = this.getModules().filter((config) => !!config.agentDraft).length;
    for (const filter of MODULE_MANAGER_FILTERS) {
      if (filter.id === "drafts") group.createSpan({ cls: "molbio-module-filter-gap", attr: { role: "separator", "aria-hidden": "true" } });
      const chip = group.createEl("button", {
        cls: "molbio-filter-chip",
        text: filter.id === "drafts" && drafts > 0 ? `${filter.label} (${drafts})` : filter.label,
        attr: {
          type: "button",
          "aria-pressed": String(this.activeTab === filter.id),
          "aria-description": filter.desc,
          "data-module-filter": filter.id,
        },
      });
      chip.addEventListener("click", () => {
        if (this.activeTab === filter.id) return;
        this.activeTab = filter.id;
        this.render();
      });
    }
  }

  /**
   * The Agent tab lists only adapters whose attested approval is current.
   * When a candidate has no fresh display status, show one checking state and
   * render the list once every check has finished, instead of hashing on the
   * render path or listing adapters that may drop out.
   */
  private renderAgentExposureCheck(): boolean {
    const candidates = this.getModules().filter((config) =>
      config.enabled && config.agentEnabled && !!config.approval?.agentApprovedAt);
    const unchecked = candidates.filter((config) => !this.cachedDisplayStatus(config));
    if (unchecked.length === 0) return false;
    const checking = this.listEl.createDiv({ cls: "molbio-module-empty", attr: { role: "status" } });
    checking.createEl("p", { text: `Checking which adapters agents can use (${unchecked.length})…` });
    const session = this.captureModalSession();
    void Promise.all(unchecked.map((config) => this.requestDisplayStatus(config))).then((results) => {
      if (!results.every(Boolean)) return;
      if (!this.isModalSessionCurrent(session) || this.activeTab !== "agent" || !checking.isConnected) return;
      this.render();
    });
    return true;
  }

  // ---------------------------------------------------------------------------
  // Guided setup: choose a capability → find or install the tool →
  // test it with the recipe's real fixture → turn it on → use it.
  // ---------------------------------------------------------------------------

  private guidedRecipes(capability: ModuleSetupCapability): GuidedModuleRecipe[] {
    return guidedRecipesForCapability(capability, this.setupOptions);
  }

  private selectedGuidedRecipe(): GuidedModuleRecipe | null {
    const recipes = this.guidedRecipes(this.setupCapability);
    const chosen = this.setupToolChoice.get(this.setupCapability);
    const configuredActive = recipes.find((recipe) => {
      const config = this.getModules().find((entry) => entry.id === recipe.id);
      return config ? this.displayStatusEntry(config)?.display.locallyActive === true : false;
    });
    return recipes.find((recipe) => recipe.id === chosen)
      ?? configuredActive
      ?? recipes.find((recipe) => this.getModules().some((entry) => entry.id === recipe.id))
      ?? recipes[0]
      ?? null;
  }

  /** One short line per capability card. Reads memory only. */
  private setupCapabilityStatus(capability: ModuleSetupCapability): { text: string; state: "on" | "started" | "none" } {
    const modules = this.getModules();
    const configured = this.guidedRecipes(capability)
      .map((recipe) => ({ recipe, config: modules.find((entry) => entry.id === recipe.id) }))
      .filter((entry): entry is { recipe: GuidedModuleRecipe; config: LocalModuleConfig } => !!entry.config);
    const active = configured.find(({ config }) => this.displayStatusEntry(config)?.display.locallyActive === true);
    if (active) return { text: `On: ${active.recipe.setup.toolName}`, state: "on" };
    if (configured.length > 0) return { text: "Not finished", state: "started" };
    return { text: "Not set up", state: "none" };
  }

  private renderSetup(): void {
    const wrap = this.listEl.createDiv({ cls: "molbio-module-setup" });
    // A hidden label, not aria-label: Obsidian shows an aria-label as a tooltip over the dialog.
    wrap.createSpan({ cls: "molbio-sr-only", text: "What do you want to set up?", attr: { id: "molbio-module-setup-ask" } });
    const choices = wrap.createDiv({
      cls: "molbio-module-setup-capabilities",
      attr: { role: "group", "aria-labelledby": "molbio-module-setup-ask" },
    });
    const recipesView = this.activeTab === "recipes";
    for (const info of MODULE_SETUP_CAPABILITIES) {
      const status = this.setupCapabilityStatus(info.id);
      const selected = info.id === this.setupCapability && !recipesView;
      const choice = choices.createEl("button", {
        cls: "molbio-module-setup-capability",
        attr: {
          type: "button",
          "aria-pressed": String(selected),
          "data-setup-action": `capability-${info.id}`,
          "data-setup-capability": info.id,
        },
      });
      choice.toggleClass("is-active", selected);
      const icon = choice.createSpan({ cls: "molbio-module-setup-capability-icon" });
      setIcon(icon, info.icon);
      const text = choice.createSpan({ cls: "molbio-module-setup-capability-text" });
      text.createSpan({ cls: "molbio-module-setup-capability-title", text: info.title });
      text.createSpan({ cls: "molbio-module-setup-capability-summary", text: info.summary });
      // A row is its title and, once there is something to say, its state (On: tool, Not finished).
      const foot = text.createSpan({ cls: "molbio-module-setup-capability-foot" });
      foot.createSpan({
        cls: `molbio-module-setup-capability-status molbio-module-setup-capability-status--${status.state}`,
        text: status.text,
      });
      choice.addEventListener("click", () => {
        this.setupCapability = info.id;
        this.activeTab = "setup";
        this.renderPreservingFocus();
        this.revealSetupPanel();
      });
    }

    // Starter recipes are the last row of the same list: ready-made drafts instead of a guided tool.
    const recipesRow = choices.createEl("button", {
      cls: "molbio-module-setup-capability molbio-module-setup-capability--recipes",
      attr: { type: "button", "aria-pressed": String(recipesView), "data-setup-action": "capability-recipes" },
    });
    recipesRow.toggleClass("is-active", recipesView);
    setIcon(recipesRow.createSpan({ cls: "molbio-module-setup-capability-icon" }), "file-plus");
    const recipesText = recipesRow.createSpan({ cls: "molbio-module-setup-capability-text" });
    recipesText.createSpan({ cls: "molbio-module-setup-capability-title", text: "Starter recipes" });
    recipesText.createSpan({ cls: "molbio-module-setup-capability-summary", text: RECIPES_SUMMARY });
    recipesRow.addEventListener("click", () => {
      this.activeTab = "recipes";
      this.renderPreservingFocus();
      this.revealSetupPanel();
    });
    if (recipesView) {
      const panel = wrap.createEl("section", { cls: "molbio-module-setup-panel molbio-module-setup-panel--recipes", attr: { "aria-label": "Starter recipes", "data-setup-view": "recipes" } });
      panel.createEl("h4", { text: "Starter recipes" });
      panel.createEl("p", { cls: "molbio-module-setup-panel-summary", text: RECIPES_SUMMARY });
      this.renderRecipes(panel);
      return;
    }

    const recipe = this.selectedGuidedRecipe();
    if (!recipe) return;
    const config = this.getModules().find((entry) => entry.id === recipe.id);
    const display = config ? this.displayStatusEntry(config) : null;
    if (config && !display?.fresh) {
      // Fill in step states once the async check ends; never check inline.
      const session = this.captureModalSession();
      void this.requestDisplayStatus(config).then((resolved) => {
        if (resolved && this.isModalSessionCurrent(session) && this.activeTab === "setup") this.renderPreservingFocus();
      });
    }

    const capability = MODULE_SETUP_CAPABILITIES.find((info) => info.id === this.setupCapability)!;
    const panel = wrap.createEl("section", {
      cls: "molbio-module-setup-panel",
      attr: { "aria-label": `Set up: ${capability.title}`, "data-setup-recipe": recipe.id },
    });
    panel.createEl("h4", { text: capability.title });
    const recipes = this.guidedRecipes(this.setupCapability);
    // What the chosen row does is said here, over its steps. With several tools the "Tool" row under the title
    // already names them, and the summary's own list of tools could differ from it, so it is not said twice.
    if (recipes.length > 1) this.renderSetupToolChooser(panel, recipes, recipe);
    else panel.createEl("p", { cls: "molbio-module-setup-panel-summary", text: capability.summary });
    if (recipe.setup.workflow === "crispr-genome" && recipe.source) {
      const source = this.setupMessage(panel, `${recipe.source.license} ${recipe.source.notes ?? ""}`.trim());
      source.createEl("a", { text: " GuideScan2 source", attr: { href: recipe.source.url, target: "_blank", rel: "noopener noreferrer" } });
    }

    const steps = panel.createEl("ol", { cls: "molbio-module-setup-steps" });
    const located = this.renderSetupLocateStep(steps, recipe, config, display?.display ?? null);
    // Steps 2 to 4 wait under a tool that is found, configured, or that the person can install with a listed command.
    if (located || this.activeModuleRuns.has(recipe.id) || this.setupTests.has(recipe.id) || display?.display.readiness.configured || this.setupFind.get(recipe.id)?.candidates.length ||
      (!moduleSetupUnsupportedReason(recipe.setup, this.setupOptions.platform) && (!!recipe.setup.helperId || this.installCommands(recipe).length > 0))) {
      const tested = this.renderSetupTestStep(steps, recipe, config, display?.display ?? null, located);
      const active = this.renderSetupEnableStep(steps, recipe, config, display?.display ?? null, tested);
      this.renderSetupUseStep(steps, recipe, config, active);
    }

    const advanced = panel.createEl("details", { cls: "molbio-module-setup-advanced" });
    advanced.createEl("summary", { text: "Advanced: command, arguments, and environment" });
    advanced.open = this.openAdvanced.has(recipe.id);
    advanced.createEl("p", {
      text: "Edit the exact command MolBio runs, its arguments, timeout and environment variable names, or let agents use this tool. Any change needs a new test before the tool can run.",
    });
    const advancedActions = advanced.createDiv({ cls: "molbio-module-setup-actions" });
    this.setupButton(advancedActions, "Edit command and arguments", "pencil", `advanced-edit-${recipe.id}`, () => {
      const current = this.getModules().find((entry) => entry.id === recipe.id) ?? recipe.config;
      this.openConfigEditor(current);
    });
    this.setupButton(advancedActions, "Copy agent prompt", "bot", `advanced-prompt-${recipe.id}`, () => void this.copyRecipePrompt(recipe));
  }

  /**
   * The steps for the chosen row sit under the rows in a narrow dialog: when their heading is below the fold, scroll it
   * into view, never so far that the chosen row leaves the top. Beside the rows the steps are already in view.
   */
  private revealSetupPanel(): void {
    const body = this.bodyEl;
    const panel = this.listEl.querySelector<HTMLElement>(".molbio-module-setup-panel");
    const card = this.listEl.querySelector<HTMLElement>(".molbio-module-setup-capability.is-active");
    if (!body || !panel || !card || this.setupSideBySide()) return;
    const top = body.getBoundingClientRect().top;
    const offset = panel.getBoundingClientRect().top - top;
    if (offset > body.clientHeight - 48) body.scrollTop += Math.min(offset, card.getBoundingClientRect().top - top) - 4;
  }

  private renderSetupToolChooser(parent: HTMLElement, recipes: GuidedModuleRecipe[], selected: GuidedModuleRecipe): void {
    const row = parent.createDiv({ cls: "molbio-module-setup-tools", attr: { role: "group", "aria-label": "Tool" } });
    row.createSpan({ cls: "molbio-module-setup-tools-label", text: "Tool" });
    for (const recipe of recipes) {
      const unsupported = moduleSetupUnsupportedReason(recipe.setup, this.setupOptions.platform);
      const button = row.createEl("button", {
        cls: "molbio-module-setup-tool",
        text: recipe.setup.toolName,
        attr: {
          type: "button",
          "aria-pressed": String(recipe.id === selected.id),
          "data-setup-action": `tool-${recipe.id}`,
          ...(unsupported ? { "aria-description": unsupported } : {}),
        },
      });
      button.toggleClass("is-active", recipe.id === selected.id);
      button.toggleClass("is-unsupported", !!unsupported);
      button.addEventListener("click", () => {
        this.setupToolChoice.set(this.setupCapability, recipe.id);
        this.renderPreservingFocus();
      });
    }
  }

  private setupStep(
    list: HTMLElement,
    key: "locate" | "test" | "enable" | "use",
    number: number,
    title: string,
    state: "done" | "current" | "blocked" | "error" | "checking",
  ): HTMLElement {
    const item = list.createEl("li", {
      cls: `molbio-module-setup-step molbio-module-setup-step--${state}`,
      attr: { "data-setup-step": key, "data-step-state": state },
    });
    const marker = item.createSpan({ cls: "molbio-module-setup-step-marker", attr: { "aria-hidden": "true" } });
    if (state === "done") setIcon(marker, "check");
    else marker.setText(String(number));
    const body = item.createDiv({ cls: "molbio-module-setup-step-body" });
    const heading = body.createEl("h5", { text: title });
    heading.createSpan({
      cls: "molbio-module-setup-step-state",
      text: state === "done" ? " · Done" : state === "error" ? " · Needs attention" : state === "blocked" ? " · Waiting" : state === "checking" ? " · Checking" : "",
    });
    return body;
  }

  private setupButton(
    parent: HTMLElement,
    label: string,
    iconName: string,
    actionKey: string,
    onClick: () => void,
    options: { cta?: boolean; disabled?: boolean; description?: string; visibleLabel?: string } = {},
  ): HTMLButtonElement {
    const button = this.actionButton(parent, label, iconName, onClick, "normal", options.visibleLabel ?? label);
    button.setAttribute("data-setup-action", actionKey);
    if (options.cta) button.addClass("mod-cta");
    if (options.description) button.setAttribute("aria-description", options.description);
    if (options.disabled) {
      button.disabled = true;
      button.setAttribute("aria-disabled", "true");
    }
    return button;
  }

  /** Short lines that read as one message sit in one child, so the step's row gap does not open between them. */
  private setupMessageLines(parent: HTMLElement, lines: string[], tone: "info" | "ok"): HTMLElement {
    const group = parent.createDiv({ cls: "molbio-module-setup-lines" });
    for (const line of lines) this.setupMessage(group, line, tone);
    return group;
  }

  private setupMessage(parent: HTMLElement, text: string, tone: "info" | "missing" | "error" | "ok" = "info"): HTMLElement {
    return parent.createEl("p", {
      cls: `molbio-module-setup-message molbio-module-setup-message--${tone}`,
      text,
      attr: tone === "error" || tone === "missing" ? { role: "alert" } : {},
    });
  }

  /** Step 1. Returns true when a tool is configured and present. */
  private renderSetupLocateStep(
    list: HTMLElement,
    recipe: GuidedModuleRecipe,
    config: LocalModuleConfig | undefined,
    display: ModuleManagerDisplayStatus | null,
  ): boolean {
    const { setup } = recipe;
    const helper = !!setup.helperId;
    const program = setup.programName ?? setup.toolName;
    const title = helper ? `Install the ${setup.toolName} helper` : `Find ${program}`;
    const unsupported = moduleSetupUnsupportedReason(setup, this.setupOptions.platform);
    if (unsupported) {
      const body = this.setupStep(list, "locate", 1, title, "blocked");
      this.setupMessage(body, unsupported, "missing");
      this.setupButton(body.createDiv({ cls: "molbio-module-setup-actions" }), "Set up with my AI", "bot", `setup-ai-${recipe.id}`, () => void this.copyRecipePrompt(recipe));
      return false;
    }
    if (config?.agentDraft) {
      const body = this.setupStep(list, "locate", 1, title, "error");
      this.setupMessage(body, `An agent submitted ${recipe.label} for review. Review it under Installed, in To review, first.`, "missing");
      this.setupButton(body.createDiv({ cls: "molbio-module-setup-actions" }), "Open Drafts", "shield-alert", `drafts-${recipe.id}`, () => {
        this.activeTab = "drafts";
        this.render();
      });
      return false;
    }
    if (helper) return this.renderSetupHelperLocate(list, recipe, config, display, title);

    const present = !!config?.commandPath && display?.readiness.configured === true;
    if (config?.commandPath && !display) {
      const body = this.setupStep(list, "locate", 1, title, "checking");
      this.setupMessage(body, `Checking ${config.commandPath}…`);
      return false;
    }
    const find = this.setupFind.get(recipe.id);
    if (!find && (!present || recipe.setup.presetHelperId)) void this.findSetupTool(recipe, false);
    if (present && !find?.showResults) {
      const body = this.setupStep(list, "locate", 1, title, "done");
      this.setupMessage(body, `Using ${config.commandPath}.`, "ok");
      const actions = body.createDiv({ cls: "molbio-module-setup-actions" });
      this.setupButton(actions, `Find ${program} again`, "search", `find-${recipe.id}`, () => void this.findSetupTool(recipe));
      this.renderSetupChooseFile(body, recipe);
      return true;
    }
    const body = this.setupStep(list, "locate", 1, title, present ? "done" : config?.commandPath ? "error" : "current");
    if (config?.commandPath && !present) {
      this.setupMessage(body, `${program} is no longer at ${config.commandPath}. Find it again or choose the program.`, "error");
    }
    const commands = this.installCommands(recipe);
    // While other copies are listed, the program in use stays listed first and the later steps keep their state.
    // A deleted chosen program is not offered from stale discovery results.
    const candidates = present
      ? [{ path: config.commandPath }, ...(find?.candidates ?? []).filter((candidate) => candidate.path !== config.commandPath)] : (find?.candidates ?? []).filter(candidate => candidate.path !== config?.commandPath);
    if (!find || find.status === "finding") {
      this.setupMessage(body, `Looking for ${program} in the usual install folders and conda environments…`).setAttribute("role", "status");
    } else if (candidates.length === 0 && !find.candidates.length) {
      // Said only when the search itself found nothing, not when the list is empty because the deleted program was
      // dropped from it ("… is no longer at …" then stands alone, and Find searches again).
      this.setupMessage(
        body,
        commands.length
          ? `${program} was not found on this computer.`
          : `${program} is not installed on this computer. ${moduleSetupInstallHint(setup, this.setupOptions.platform)} Then click Find ${program}.`,
      ).setAttribute("role", "status");
    }
    if (candidates.length) {
      const found = body.createEl("ul", { cls: "molbio-module-setup-candidates" });
      for (const candidate of candidates) {
        const row = found.createEl("li");
        row.createEl("code", { text: candidate.path });
        const inUse = config?.commandPath === candidate.path && present;
        this.setupButton(row, inUse ? "In use" : "Use this", inUse ? "check" : "arrow-right", `use-${recipe.id}-${candidate.path}`, () =>
          void this.useSetupTool(recipe, candidate.path), { cta: !inUse && found.childElementCount === 1, disabled: inUse });
      }
    }
    // With a program found and not yet chosen, step 1 leads with it; the other ways to get one fold
    // under one line (open while one is in use, and after a redraw).
    let rest: HTMLElement = body;
    if (candidates.length && !present && find?.status !== "finding") {
      const others = body.createEl("details", { cls: "molbio-module-setup-others" });
      others.open = this.setupOthersOpen?.has(recipe.id) || !!find?.error || !!find?.wrapperWarning;
      others.addEventListener("toggle", () => { if (others.open) this.setupOthersOpen?.add(recipe.id); else this.setupOthersOpen?.delete(recipe.id); });
      others.createEl("summary", { text: commands.length ? `Or search again, install ${setup.toolName}, or choose another file` : "Or search again, or choose another file" });
      rest = others;
      // Without a package command, the preparation steps that the not-found line carries are said here.
      if (!commands.length) this.setupMessage(others, moduleSetupInstallHint(setup, this.setupOptions.platform));
    }
    // A program in use needs no install commands; the person asked only to see the other copies.
    if (!present && commands.length) this.renderSetupInstallOutside(rest, recipe, commands, program);
    const actions = rest.createDiv({ cls: "molbio-module-setup-actions" });
    this.setupButton(actions, `Find ${program}`, "search", `find-${recipe.id}`, () => void this.findSetupTool(recipe), {
      disabled: find?.status === "finding",
    });
    if (!present) this.setupButton(actions, "Set up with my AI", "bot", `setup-ai-${recipe.id}`, () => void this.copyRecipePrompt(recipe));
    this.renderSetupChooseFile(rest, recipe);
    return present;
  }

  private installCommands(recipe: GuidedModuleRecipe): ModuleInstallCommand[] {
    return moduleSetupInstallCommands(recipe.setup, this.setupOptions.platform);
  }

  /** MolBio installs no programs: the person copies a package-manager command, runs it in a terminal, then clicks Find. */
  private renderSetupInstallOutside(parent: HTMLElement, recipe: GuidedModuleRecipe, commands: readonly ModuleInstallCommand[], program: string): void {
    const card = parent.createDiv({ cls: "molbio-module-setup-install", attr: { "data-setup-install": recipe.id } });
    card.createEl("p", { cls: "molbio-module-setup-install-title", text: "Install outside Obsidian" });
    const list = card.createEl("ul", { cls: "molbio-module-setup-commands" });
    for (const entry of commands) {
      const row = list.createEl("li", { cls: "molbio-module-setup-command", attr: { "data-setup-manager": entry.manager } });
      row.createSpan({ cls: "molbio-module-setup-command-manager", text: entry.manager });
      row.createEl("code", { text: entry.command });
      this.setupButton(row, `Copy the ${entry.manager} command`, "copy", `copy-${entry.manager.toLowerCase()}-${recipe.id}`,
        () => void this.copySetupCommand(entry), { visibleLabel: "Copy" });
      if (entry.note) row.createEl("p", { cls: "molbio-module-setup-command-note", text: entry.note });
    }
    const condaOnly = commands.every((entry) => entry.manager === "conda");
    if (condaOnly) {
      const platform = moduleSetupPlatform(this.setupOptions.platform);
      const guide = this.setupMessage(card, "This needs conda (Miniconda or Miniforge). If you do not have it, install it first: ");
      guide.createEl("a", {
        text: platform === "darwin" ? "conda on macOS" : "conda on Linux",
        attr: { href: `https://docs.conda.io/projects/conda/en/latest/user-guide/install/${platform === "darwin" ? "macos" : "linux"}.html`, target: "_blank", rel: "noopener noreferrer" },
      });
    }
    if (commands.some((entry) => entry.manager === "conda")) {
      this.setupMessage(card, `A conda command makes its own environment, with a name that starts with molbio-. If conda asks to remove an environment that already exists, answer n, then click Find ${program}: the tool may already be there. If it is not, run the command again with a different name after -n.`);
    }
    this.setupMessage(card, `${commands.length === 1 ? "Run it" : "Run one"} in a terminal, then click Find ${program}.`);
  }

  private async copySetupCommand(entry: ModuleInstallCommand): Promise<void> {
    try {
      await navigator.clipboard.writeText(entry.command);
      notify.copied(`the ${entry.manager} command`);
    } catch {
      notify.warn("Could not copy the command. Select it and copy it instead.");
    }
  }

  private renderSetupHelperLocate(
    list: HTMLElement,
    recipe: GuidedModuleRecipe,
    config: LocalModuleConfig | undefined,
    display: ModuleManagerDisplayStatus | null,
    title: string,
  ): boolean {
    const { setup } = recipe;
    const helperState = this.setupHelper.get(recipe.id);
    if (!helperState) {
      void this.inspectSetupHelper(recipe);
    }
    if (!helperState || helperState === "checking" || (config && !display)) {
      const body = this.setupStep(list, "locate", 1, title, "checking");
      this.setupMessage(body, `Checking the ${setup.toolName} helper…`).setAttribute("role", "status");
      return false;
    }
    const usesHelper = usesModuleHelper(config, helperState.path, helperState.interpreter);
    const ready = helperState.installed && helperState.interpreterPresent && usesHelper && display?.readiness.configured === true;
    if (ready) {
      const body = this.setupStep(list, "locate", 1, title, "done");
      this.setupMessage(
        body,
        `${setup.toolName} helper ${helperState.version} is installed in ${dirnameOf(dirnameOf(dirnameOf(helperState.path)))} and runs with ${helperState.interpreter}.`,
        "ok",
      );
      this.setupButton(body.createDiv({ cls: "molbio-module-setup-actions" }), "Reinstall helper", "refresh-cw", `install-${recipe.id}`, () =>
        void this.installSetupHelper(recipe));
      return true;
    }
    const body = this.setupStep(list, "locate", 1, title, helperState.modified ? "error" : "current");
    if (!helperState.interpreterPresent) {
      this.setupMessage(
        body,
        `This helper runs with ${helperState.interpreter}, which is not on this computer. ${moduleSetupInstallHint(setup, this.setupOptions.platform)}`,
        "missing",
      );
      return false;
    }
    if (helperState.modified) {
      // The step title already names the tool, so the line does not repeat it.
      this.setupMessage(body, `The helper file changed after install. Reinstall to restore MolBio's version ${helperState.version}.`, "error");
    } else {
      // Two short lines: what it is, then where it goes and what runs it.
      this.setupMessageLines(body, [
        `MolBio includes this helper (version ${helperState.version}).`,
        `Installs in your user folder, not your vault. Runs with ${helperState.interpreter}.`,
      ], "info");
    }
    this.setupButton(body.createDiv({ cls: "molbio-module-setup-actions" }), `Install the ${setup.toolName} helper`, "download", `install-${recipe.id}`, () =>
      void this.installSetupHelper(recipe), { cta: true, disabled: this.setupBusy === recipe.id });
    return false;
  }

  private renderSetupChooseFile(parent: HTMLElement, recipe: GuidedModuleRecipe): void {
    const row = parent.createDiv({ cls: "molbio-module-setup-choose" });
    const picker = row.createEl("input", {
      cls: "molbio-module-setup-file-input",
      attr: { type: "file", tabindex: "-1", "aria-hidden": "true" },
    });
    picker.addEventListener("change", () => {
      const file = picker.files?.[0];
      const path = file ? localFilePath(file) : "";
      if (path) void this.useSetupTool(recipe, path);
      else if (file) this.setupFind.set(recipe.id, { ...(this.setupFind.get(recipe.id) ?? { status: "done", candidates: [] }), error: "MolBio could not read that file's location. Paste its full path instead.", showResults: true });
    });
    this.setupButton(row, "Choose file…", "folder-open", `choose-${recipe.id}`, () => picker.click());
    const label = row.createEl("label", { cls: "molbio-module-setup-path" });
    label.createSpan({ cls: "molbio-module-setup-path-label", text: "or path" });
    const input = label.createEl("input", {
      attr: { type: "text", placeholder: `/path/to/${recipe.setup.executableNames[0] ?? "tool"}`, "aria-label": `Full path to ${recipe.setup.programName ?? recipe.setup.toolName}`, spellcheck: "false", "data-setup-action": `path-${recipe.id}` },
    });
    // A redraw recreates the field; keep what the person typed.
    input.value = this.setupPathDrafts.get(recipe.id) ?? "";
    input.addEventListener("input", () => { this.setupPathDrafts.set(recipe.id, input.value); });
    const usePath = this.setupButton(row, "Use path", "arrow-right", `use-path-${recipe.id}`, () => void this.useSetupTool(recipe, input.value));
    input.addEventListener("keydown", (event: KeyboardEvent) => {
      if (event.key !== "Enter") return;
      event.preventDefault();
      usePath.click();
    });
    const find = this.setupFind.get(recipe.id);
    const error = [find?.error, find?.wrapperWarning].filter(Boolean).join(" ");
    if (error) this.setupMessage(parent, error, "error");
  }

  private async findSetupTool(recipe: GuidedModuleRecipe, explicit = true): Promise<void> {
    const session = this.captureModalSession();
    // A person who asks to find the program again gets the program in use re-checked too, not its 15-second-old state.
    if (explicit) this.invalidateDisplayStatus();
    this.setupFind.set(recipe.id, { status: "finding", candidates: [], showResults: true });
    if (this.activeTab === "setup") this.renderPreservingFocus();
    let candidates: ModuleToolCandidate[] = [];
    try {
      candidates = await findModuleTool(recipe.setup, this.setupOptions);
    } catch {
      candidates = [];
    }
    const wrapper = recipe.setup.presetHelperId ? await inspectModulePresetHelper(recipe.setup.presetHelperId, this.setupOptions.helperRoot) : null;
    if (!this.isModalSessionCurrent(session)) return;
    const config = this.getModules().find((entry) => entry.id === recipe.id);
    const showResults = explicit || !config?.commandPath || !candidates.some((candidate) => candidate.path === config.commandPath);
    this.setupFind.set(recipe.id, { status: "done", candidates, showResults,
      wrapperWarning: wrapper?.modified ? `The wrapper at ${wrapper.path.replace(homedir(), "~")} differs from MolBio's copy; MolBio left it as it is.` : undefined });
    if (this.activeTab === "setup") this.renderPreservingFocus();
  }

  private async useSetupTool(recipe: GuidedModuleRecipe, path: string): Promise<void> {
    const session = this.captureModalSession();
    const problem = await checkChosenModuleTool(path);
    if (!this.isModalSessionCurrent(session)) return;
    if (problem) {
      this.setupFind.set(recipe.id, { ...(this.setupFind.get(recipe.id) ?? { status: "done", candidates: [] }), error: problem, showResults: true });
      this.renderPreservingFocus();
      return;
    }
    await this.saveGuidedConfig(recipe, path.trim());
    if (!this.isModalSessionCurrent(session)) return;
    this.setupFind.set(recipe.id, { ...(this.setupFind.get(recipe.id) ?? { status: "done", candidates: [] }), error: undefined, showResults: false });
    notify.ok(`${recipe.setup.toolName}: using ${path.trim()}. Next, test it.`);
    this.renderPreservingFocus();
  }

  private async saveGuidedConfig(recipe: GuidedModuleRecipe, commandPath: string, expectedDigest?: string | null): Promise<boolean> {
    const session = this.captureModalSession();
    // A newer adapter choice wins before the wrapper is written, and again after.
    const before = this.getModules().find((entry) => entry.id === recipe.id);
    if (expectedDigest !== undefined && (before ? localModuleConfigSecurityDigest(before) : null) !== expectedDigest) return false;
    const helperChanged = await this.preparePreset(recipe.id);
    if (!this.isModalSessionCurrent(session)) return false;
    const modules = this.getModules();
    const existing = modules.find((entry) => entry.id === recipe.id);
    if (expectedDigest !== undefined && (existing ? localModuleConfigSecurityDigest(existing) : null) !== expectedDigest) return false;
    const next = guidedModuleConfig(recipe, commandPath, existing);
    if (!helperChanged && existing && existing.commandPath === commandPath) {
      const unchanged = recipe.setup.workflow === "crispr-genome"
        ? localModuleConfigSecurityDigest(existing) === localModuleConfigSecurityDigest(next)
        : !(recipe.setup.helperId || recipe.setup.presetHelperId)
          || (recipe.config.args.length === existing.args.length
            && recipe.config.args.every((arg, index) => existing.args[index] === arg)
            && JSON.stringify(recipe.config.probeArgs) === JSON.stringify(existing.probeArgs));
      if (unchanged) return true;
    }
    // A rewritten preset wrapper is another program under the same path and arguments.
    if (helperChanged) { delete next.lastHealthCheck; delete next.lastRun; }
    this.cancelModuleRun(recipe.id);
    this.setupTestOutcome.delete(recipe.id);
    await this.setModules(existing
      ? modules.map((entry) => entry.id === recipe.id ? next : entry)
      : [...modules, next]);
    return true;
  }

  private async inspectSetupHelper(recipe: GuidedModuleRecipe): Promise<void> {
    const session = this.captureModalSession();
    this.setupHelper.set(recipe.id, "checking");
    let status: ModuleHelperStatus | null = null;
    try {
      status = await inspectRecipeHelper(recipe, this.setupOptions);
    } catch {
      status = null;
    }
    if (!this.isModalSessionCurrent(session)) return;
    if (status) this.setupHelper.set(recipe.id, status);
    else this.setupHelper.delete(recipe.id);
    if (this.activeTab === "setup") this.renderPreservingFocus();
  }

  private async installSetupHelper(recipe: GuidedModuleRecipe): Promise<void> {
    const session = this.captureModalSession();
    this.setupBusy = recipe.id;
    this.renderPreservingFocus();
    try {
      const status = await installRecipeHelper(recipe, this.setupOptions);
      if (!status || !this.isModalSessionCurrent(session)) return;
      this.setupHelper.set(recipe.id, status);
      if (!status.interpreterPresent) {
        notify.warn(`${recipe.setup.toolName} helper installed, but ${status.interpreter} is missing.`);
        return;
      }
      await this.saveGuidedConfig(recipe, status.interpreter);
      notify.ok(`Installed the ${recipe.setup.toolName} helper ${status.version}. Next, test it.`);
    } catch (error) {
      notify.warn(`Could not install the ${recipe.setup.toolName} helper: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      if (this.setupBusy === recipe.id) this.setupBusy = null;
      if (this.isModalSessionCurrent(session)) this.renderPreservingFocus();
    }
  }

  /** Step 2. Returns true when the current configuration passed its fixture test. */
  private renderSetupTestStep(
    list: HTMLElement,
    recipe: GuidedModuleRecipe,
    config: LocalModuleConfig | undefined,
    display: ModuleManagerDisplayStatus | null,
    located: boolean,
  ): boolean {
    const fixture = plainFixture(recipe.setup.fixtureLabel);
    const title = `Test with ${fixture.plain}`;
    const activeRun = this.activeModuleRuns.get(recipe.id);
    const run = activeRun?.phase === "guided-run" ? undefined : activeRun;
    const testing = this.setupTests.has(recipe.id);
    if (!run && (testing || (!display && config && (located || config.commandPath)))) {
      const body = this.setupStep(list, "test", 2, title, "checking");
      this.setupMessage(body, testing ? "Testing…" : "Checking the last test…").setAttribute("role", "status");
      return false;
    }
    if ((!located && !run) || !config) {
      const body = this.setupStep(list, "test", 2, title, "blocked");
      this.setupMessage(body, `MolBio tests ${recipe.setup.toolName} on ${fixture.detail}.`);
      return false;
    }
    if (run) {
      const body = this.setupStep(list, "test", 2, title, "checking");
      const actions = body.createDiv({ cls: "molbio-module-setup-actions" });
      this.renderModuleRunState(actions, config, run);
      return false;
    }
    const tested = display?.readiness.fixtureTested === true;
    const outcome = this.setupTestOutcome.get(recipe.id);
    if (tested) {
      const body = this.setupStep(list, "test", 2, title, "done");
      this.setupMessage(body, `Passed. ${config.lastRun?.message ?? ""}`.trim(), "ok");
      this.setupButton(body.createDiv({ cls: "molbio-module-setup-actions" }), "Test again", "flask-conical", `test-${recipe.id}`, () =>
        void this.runSetupTest(recipe), { disabled: !!activeRun });
      return true;
    }
    const failed = outcome && !outcome.passed && outcome.snapshotKey === localModuleConfigSnapshotKey(config);
    const body = this.setupStep(list, "test", 2, title, failed ? "error" : "current");
    if (failed) {
      this.setupMessage(body, `${recipe.setup.toolName} did not pass. ${outcome.message} ${setupTestNextAction(recipe, outcome)}`.trim(), "error");
    } else {
      this.setupMessage(body, `MolBio tests ${recipe.setup.toolName} on ${fixture.detail}.`);
    }
    this.setupButton(body.createDiv({ cls: "molbio-module-setup-actions" }), failed ? "Test again" : title, "flask-conical", `test-${recipe.id}`, () =>
      void this.runSetupTest(recipe), { cta: !failed, disabled: !!activeRun });
    return false;
  }

  /** Probe, then the fixture test, with results shown in the step instead of a dialog. */
  private async runSetupTest(recipe: GuidedModuleRecipe): Promise<void> {
    const session = this.captureModalSession();
    const id = recipe.id;
    if (this.setupTests.has(id) || !this.getModules().some((entry) => entry.id === id)) return;
    this.setupTests.add(id);
    try {
      // A Test clears step 4's last error or "Cancelled."; a finished result, its saved path and a typed DOI stay.
      const use = this.setupUse.get(id);
      if (use?.error) this.setupUse.set(id, { ...use, error: undefined });
      this.setupTestOutcome.delete(id);
      const probe = await this.probeModule(id);
      if (!this.isModalSessionCurrent(session)) return;
      const afterProbe = this.getModules().find((entry) => entry.id === id);
      if (!probe || !afterProbe) return;
      if (!probe.ok) {
        this.setupTestOutcome.set(id, {
          passed: false,
          message: probe.message,
          errorCode: probe.errorCode,
          snapshotKey: localModuleConfigSnapshotKey(afterProbe),
        });
        return;
      }
      const test = await this.testModule(id, { showResult: false });
      if (!this.isModalSessionCurrent(session)) return;
      const afterTest = this.getModules().find((entry) => entry.id === id);
      if (test && afterTest) {
        this.setupTestOutcome.set(id, { ...test, snapshotKey: localModuleConfigSnapshotKey(afterTest) });
        if (test.passed) notify.ok(`${recipe.setup.toolName} passed. Next, turn it on.`);
      }
    } finally {
      if (this.isModalSessionCurrent(session)) {
        this.setupTests.delete(id);
        this.renderPreservingFocus();
      }
    }
  }

  /** Step 3. Returns true when the tool is approved for local runs. */
  private renderSetupEnableStep(
    list: HTMLElement,
    recipe: GuidedModuleRecipe,
    config: LocalModuleConfig | undefined,
    display: ModuleManagerDisplayStatus | null,
    tested: boolean,
  ): boolean {
    const title = `Turn on ${recipe.setup.toolName}`;
    if (!tested || !config || !display) {
      const body = this.setupStep(list, "enable", 3, title, "blocked");
      this.setupMessage(body, "Pass the test first.");
      return false;
    }
    if (display.locallyActive) {
      const body = this.setupStep(list, "enable", 3, title, "done");
      // Two short lines: what the state means, then who else may use it.
      this.setupMessageLines(body, [
        "On. Runs only when you start it, after checking it is unchanged.",
        "Agents cannot use it unless you allow that under Advanced.",
      ], "ok");
      this.setupButton(body.createDiv({ cls: "molbio-module-setup-actions" }), `Turn off ${recipe.setup.toolName}`, "pause", `disable-${recipe.id}`, () =>
        void this.toggleModule(recipe.id, "disable"));
      return true;
    }
    const body = this.setupStep(list, "enable", 3, title, "current");
    this.setupMessage(body, `${recipe.setup.toolName} passed its test. Turn it on to use it.`);
    this.setupButton(body.createDiv({ cls: "molbio-module-setup-actions" }), title, "power", `enable-${recipe.id}`, () =>
      void this.toggleModule(recipe.id, "approve"), { cta: true });
    return false;
  }

  private renderSetupUseStep(
    list: HTMLElement,
    recipe: GuidedModuleRecipe,
    config: LocalModuleConfig | undefined,
    active: boolean,
  ): void {
    const workflow = recipe.setup.workflow;
    const title = workflow === "msa"
      ? "Align sequences in Multiple-sequence alignment (MSA)"
      : workflow === "doi-lookup"
        ? "Look up a paper"
        : workflow === "crispr-genome"
          ? "Add a local genome index"
          : `Run ${recipe.setup.toolName} on a plasmid`;
    const body = this.setupStep(list, "use", 4, title, active && config ? "current" : "blocked");
    if (!active || !config) {
      this.setupMessage(body, "Available once the tool is on.");
    } else {
      const actions = body.createDiv({ cls: "molbio-module-setup-actions" });
      if (workflow === "msa") {
        this.setupMessage(body, `Multiple-sequence alignment (MSA) will use ${recipe.setup.toolName}. You can switch back to the built-in aligner there.`);
        this.setupButton(actions, "Open multiple-sequence alignment (MSA)", "list-tree", `use-${recipe.id}`, () => void this.openSetupMultiAlign(config), { cta: true });
        return;
      }
      if (workflow === "crispr-genome") {
        this.renderGuideScanReferencePicker(body, actions, config);
        this.setupButton(actions, "Open Find CRISPR guides", "scissors", `use-${recipe.id}`, () => {
          const commands = (this.app as App & { commands?: { executeCommandById?: (id: string) => boolean } }).commands;
          this.close();
          if (commands?.executeCommandById?.("molbio:find-crispr-guides") !== true
            && commands?.executeCommandById?.("find-crispr-guides") !== true) {
            notify.warn("Open a plasmid with a DNA sequence, then run Find CRISPR guides from the command palette.");
          }
        });
        return;
      }
      if (workflow === "doi-lookup") this.renderSetupDoiLookup(body, recipe, config);
      else this.renderSetupPlasmidRun(body, actions, recipe, config);
    }
    const run = this.activeModuleRuns.get(recipe.id);
    if (run?.phase === "guided-run") this.renderModuleRunState(body.createDiv({ cls: "molbio-module-setup-actions" }), config ?? recipe.config, run);
  }

  private renderGuideScanReferencePicker(body: HTMLElement, actions: HTMLElement, baseConfig: LocalModuleConfig): void {
    this.setupMessage(body, "Choose an index built with RefSeq contig names (NC_…). MolBio records the assembly as configured.");
    const assembly = actions.createEl("select", {
      attr: { "aria-label": "Reference assembly", "data-setup-action": "guidescan-reference-assembly" },
    });
    assembly.createEl("option", { value: "", text: "Choose assembly…" });
    for (const name of Object.keys(GUIDESCAN_REFERENCE_ACCESSIONS)) {
      assembly.createEl("option", { value: name, text: name });
    }
    const picker = actions.createEl("input", {
      cls: "molbio-module-setup-file-input",
      attr: { type: "file", accept: ".forward", tabindex: "-1", "aria-hidden": "true" },
    });
    const choose = this.setupButton(actions, "Choose .forward file…", "folder-open", "guidescan-reference-file", () => picker.click(), { cta: true });
    choose.disabled = !assembly.value;
    assembly.addEventListener("change", () => { choose.disabled = !assembly.value; });
    picker.addEventListener("change", () => {
      const file = picker.files?.[0];
      if (!file || !assembly.value) return;
      picker.value = "";
      choose.disabled = true;
      assembly.disabled = true;
      void this.addGuideScanReferenceDraft(baseConfig, localFilePath(file), assembly.value as GuideScanReference["assembly"])
        .catch((error) => notify.warn(error instanceof Error ? error.message : String(error)))
        .finally(() => {
          assembly.disabled = false;
          choose.disabled = !assembly.value;
        });
    });
  }

  private async addGuideScanReferenceDraft(baseConfig: LocalModuleConfig, path: string, assembly: GuideScanReference["assembly"]): Promise<void> {
    const session = this.captureModalSession();
    if (!path.endsWith(".forward")) throw new Error("Choose a local GuideScan2 .forward file.");
    const indexPrefix = path.slice(0, -".forward".length);
    const draft = createGuideScanReferenceConfig(baseConfig, indexPrefix, assembly);
    const validation = validateLocalModuleConfig(draft, { vaultRoot: this.activeVaultRoot() });
    if (!validation.ok) throw new Error(validation.errors.join(". "));
    const present = await Promise.all(GUIDESCAN_INDEX_COMPONENTS.map((suffix) =>
      stat(`${indexPrefix}.${suffix}`).then((entry) => entry.isFile(), () => false)));
    if (!this.isModalSessionCurrent(session)) return;
    const missing = GUIDESCAN_INDEX_COMPONENTS.filter((_suffix, index) => !present[index]);
    if (missing.length) throw new Error(`Keep all three index files together. Missing ${missing.map((suffix) => `.${suffix}`).join(", ")}.`);

    const modules = this.getModules();
    const currentBase = modules.find((entry) => entry.id === baseConfig.id);
    if (!currentBase || localModuleConfigSnapshotKey(currentBase) !== localModuleConfigSnapshotKey(baseConfig)) {
      throw new Error("GuideScan2 setup changed. Open its setup again and choose the index.");
    }
    const existingReference = modules.some((entry) => entry.id === draft.id);
    const next = existingReference
      ? modules.map((entry) => entry.id === draft.id ? draft : entry)
      : [...modules, draft];
    await saveModuleDrafts(this.plugin, next.map(entry => normalizeLocalModuleConfig(entry)));
    this.invalidateDisplayStatus();
    if (!this.isModalSessionCurrent(session)) return;
    notify.ok(`${existingReference ? "Updated" : "Added"} ${draft.label}. Probe and test its current index, then approve it.`);
    this.activeTab = "installed";
    this.render();
    this.refocusAfterEditor(`module-${draft.id}`);
  }

  private async openSetupMultiAlign(config: LocalModuleConfig): Promise<void> {
    const settings = this.plugin.settings as ModuleManagerPlugin["settings"] & { preferredMsaBackendId?: string };
    settings.preferredMsaBackendId = msaBackendIdForModule(config);
    await this.plugin.saveSettings();
    const commands = (this.app as App & { commands?: { executeCommandById?: (id: string) => boolean } }).commands;
    this.close();
    const opened = commands?.executeCommandById?.("molbio:multi-sequence-alignment") === true
      || commands?.executeCommandById?.("multi-sequence-alignment") === true;
    if (!opened) notify.warn("Open it from the command palette: MolBio: MSA: Align sequences…");
  }

  private renderSetupDoiLookup(body: HTMLElement, recipe: GuidedModuleRecipe, config: LocalModuleConfig): void {
    const state = this.setupUse.get(recipe.id) ?? {};
    const form = body.createDiv({ cls: "molbio-module-setup-choose" });
    const label = form.createEl("label", { cls: "molbio-module-setup-path" });
    label.createSpan({ cls: "molbio-module-setup-path-label", text: "DOI" });
    const input = label.createEl("input", {
      attr: { type: "text", placeholder: "10.1093/molbev/mst010", "aria-label": "DOI", spellcheck: "false", "data-setup-action": `doi-input-${recipe.id}` },
    });
    input.value = state.doi ?? "";
    input.readOnly = !!state.busy;
    input.addEventListener("input", () => { this.setupUse.set(recipe.id, { ...(this.setupUse.get(recipe.id) ?? {}), doi: input.value }); });
    const lookup = this.setupButton(form, state.busy ? "Looking up…" : "Look up", "search", `doi-lookup-${recipe.id}`, () => void this.runSetupDoiLookup(recipe, config, input.value), {
      cta: !state.lookup,
      disabled: !!state.busy,
    });
    input.addEventListener("keydown", (event: KeyboardEvent) => {
      if (event.key !== "Enter") return;
      event.preventDefault();
      lookup.click();
    });
    if (state.error) this.setupMessage(body, state.error, "error");
    if (state.lookup) {
      const result = body.createDiv({ cls: "molbio-module-setup-result" });
      result.createEl("strong", { text: state.lookup.citation.title });
      result.createEl("p", { text: describeCitation(state.lookup.citation) });
      const actions = body.createDiv({ cls: "molbio-module-setup-actions" });
      if (state.savedPath) {
        this.setupMessage(body, `Saved ${state.savedPath}.`, "ok");
        this.setupButton(actions, "Open note", "file-text", `open-${recipe.id}`, () => void this.openSetupNote(state.savedPath!));
      } else {
        this.setupButton(actions, "Save literature note", "file-plus", `save-${recipe.id}`, () => void this.saveSetupLiteratureNote(recipe), { cta: true });
      }
    }
  }

  private async runSetupDoiLookup(recipe: GuidedModuleRecipe, config: LocalModuleConfig, doi: string): Promise<void> {
    config = this.getModules().find((entry) => entry.id === config.id) ?? revokeLocalModuleExecutionApproval(config);
    const session = this.captureModalSession();
    this.setupUse.set(recipe.id, { doi, busy: true });
    this.renderPreservingFocus();
    const lookup = await this.startModuleRun(config.id, "guided-run", (signal) =>
      lookupDoiWithModule(this.app, config, doi, signal, () => this.getModules().find((entry) => entry.id === config.id)));
    if (!this.isModalSessionCurrent(session)) return;
    this.setupUse.set(recipe.id, lookup?.ok ? { doi, lookup } : { doi, error: lookup?.message ?? "The lookup did not finish. Try again." });
    this.renderPreservingFocus();
  }

  private async saveSetupLiteratureNote(recipe: GuidedModuleRecipe): Promise<void> {
    const state = this.setupUse.get(recipe.id);
    if (!state?.lookup) return;
    try {
      const path = await saveLiteratureNote(this.app, state.lookup);
      this.setupUse.set(recipe.id, { ...state, savedPath: path, error: undefined });
      notify.createdNote(state.lookup.citation.title, path);
    } catch (error) {
      this.setupUse.set(recipe.id, { ...state, error: `Could not save the note: ${error instanceof Error ? error.message : String(error)}` });
    }
    if (this.activeTab === "setup") this.renderPreservingFocus();
  }

  private renderSetupPlasmidRun(body: HTMLElement, actions: HTMLElement, recipe: GuidedModuleRecipe, config: LocalModuleConfig): void {
    const state = this.setupUse.get(recipe.id) ?? {};
    this.setupMessage(body, `Runs on the whole plasmid in the open note. To run it on part of a plasmid, select bases and choose Run module.`);
    this.setupButton(actions, state.busy ? "Running…" : "Run on the open plasmid", "play", `run-${recipe.id}`, () => void this.runSetupOnPlasmid(recipe, config), {
      cta: !state.run,
      disabled: !!state.busy,
    });
    if (state.error) this.setupMessage(body, state.error, "error");
    if (state.run) {
      const result = body.createDiv({ cls: "molbio-module-setup-result" });
      result.createEl("strong", { text: `${recipe.setup.toolName} · ${state.run.source.plasmid.name}` });
      if (!renderLocalBlastHits(result, config.id, state.run.result.outputText)) result.createEl("pre", { text: truncatePreview(state.run.result.outputText) });
      const resultActions = body.createDiv({ cls: "molbio-module-setup-actions" });
      if (state.savedPath) {
        this.setupMessage(body, `Saved ${state.savedPath}.`, "ok");
        this.setupButton(resultActions, "Open note", "file-text", `open-${recipe.id}`, () => void this.openSetupNote(state.savedPath!));
      } else {
        this.setupButton(resultActions, `Save beside ${state.run.source.file.basename}`, "file-plus", `save-${recipe.id}`, () => void this.saveSetupPlasmidRun(recipe, config), { cta: true });
      }
    }
  }

  private async runSetupOnPlasmid(recipe: GuidedModuleRecipe, config: LocalModuleConfig): Promise<void> {
    config = this.getModules().find((entry) => entry.id === config.id) ?? revokeLocalModuleExecutionApproval(config);
    const session = this.captureModalSession();
    this.setupUse.set(recipe.id, { busy: true });
    this.renderPreservingFocus();
    const run = await this.startModuleRun(config.id, "guided-run", (signal) =>
      runModuleOnOpenPlasmid(this.app, config, signal, () => this.getModules().find((entry) => entry.id === config.id)));
    if (!this.isModalSessionCurrent(session)) return;
    this.setupUse.set(recipe.id, run?.ok ? { run } : { error: run?.message ?? "The module did not finish. Try again." });
    this.renderPreservingFocus();
  }

  private async saveSetupPlasmidRun(recipe: GuidedModuleRecipe, config: LocalModuleConfig): Promise<void> {
    const state = this.setupUse.get(recipe.id);
    if (!state?.run) return;
    try {
      const path = await saveModuleRunBesidePlasmid(this.app, config, state.run);
      this.setupUse.set(recipe.id, { ...state, savedPath: path, error: undefined });
      notify.createdNote(`${recipe.setup.toolName} · ${state.run.source.plasmid.name}`, path);
    } catch (error) {
      this.setupUse.set(recipe.id, { ...state, error: error instanceof Error ? error.message : String(error) });
    }
    if (this.activeTab === "setup") this.renderPreservingFocus();
  }

  private async openSetupNote(path: string): Promise<void> {
    const file = this.app.vault.getFileByPath(path);
    if (!file) {
      notify.warn(`Could not find saved note: ${path}`);
      return;
    }
    const session = this.captureModalSession();
    try {
      await openReceiptFile(this.app, file);
      if (this.isModalSessionCurrent(session)) this.close();
    } catch {
      notify.warn(`Could not open saved note: ${path}`);
    }
  }

  /** Rebuild the list, then return keyboard focus to the same control. */
  private renderPreservingFocus(): void {
    this.render();
  }

  /** The scroll boxes (auto or scroll) around `el`, nearest first. */
  private scrollBoxesOf(el: HTMLElement): HTMLElement[] {
    const view = el.ownerDocument.defaultView;
    const boxes: HTMLElement[] = [];
    for (let box = el.parentElement; box && view; box = box.parentElement) {
      const overflow = view.getComputedStyle(box).getPropertyValue("overflow-y");
      if (overflow === "auto" || overflow === "scroll") boxes.push(box);
    }
    return boxes;
  }

  /** The lower edge of the clear part of a scroll box: a faded body hides its last 32 px under a gradient. */
  private clearBottomOf(box: HTMLElement): number {
    return box.getBoundingClientRect().bottom - (box.classList.contains("is-faded") ? 32 : 0);
  }

  /** How many pixels of `el`'s height no scroll box around it clips or fades. */
  private visibleHeightOf(el: HTMLElement): number {
    const rect = el.getBoundingClientRect();
    let top = rect.top;
    let bottom = rect.bottom;
    for (const box of this.scrollBoxesOf(el)) {
      top = Math.max(top, box.getBoundingClientRect().top);
      bottom = Math.min(bottom, this.clearBottomOf(box));
    }
    return Math.max(0, bottom - top);
  }

  /**
   * A redraw refocuses the replacement control without scrolling, so the list keeps its place. Afterwards, when the
   * redraw left the control more clipped than the one it replaced (`before` px showed; omit it for "any clipping"),
   * scroll each box that clips it by the least that shows it, to the nearest edge of its clear part (above a body's
   * fade). A control already in view, or as much in view as before, moves nothing.
   */
  private keepInView(el: HTMLElement, before = Number.POSITIVE_INFINITY): void {
    if (this.visibleHeightOf(el) + 1 >= Math.min(before, el.getBoundingClientRect().height)) return;
    for (const box of this.scrollBoxesOf(el)) {
      if (box.scrollHeight <= box.clientHeight) continue;
      const top = box.getBoundingClientRect().top;
      const bottom = this.clearBottomOf(box);
      const rect = el.getBoundingClientRect();
      if (rect.top < top) box.scrollTop -= top - rect.top;
      else if (rect.bottom > bottom) box.scrollTop += Math.min(rect.bottom - bottom, rect.top - top);
    }
  }

  private render(): void {
    // A pop-out window has its own document, so read focus from the one this dialog is in.
    const active = (this.contentEl.ownerDocument?.activeElement ?? null) as HTMLElement | null;
    const key = active && this.contentEl.contains(active) ? active.getAttribute("data-setup-action") : null;
    const step = active && this.contentEl.contains(active) ? active.closest("[data-setup-step]")?.getAttribute("data-setup-step") : null;
    const onStepHeading = !!step && active?.tagName === "H5";
    const caret = active?.tagName === "INPUT" ? [(active as HTMLInputElement).selectionStart, (active as HTMLInputElement).selectionEnd] : null;
    const filterKey = active && this.contentEl.contains(active) ? active.getAttribute("data-module-filter") : null;
    const shownBefore = active && this.contentEl.contains(active) ? this.visibleHeightOf(active) : undefined;
    // The Available columns scroll on their own, and a card's settings may be open: read both before the list is replaced.
    const choices = this.listEl.querySelector<HTMLElement>(".molbio-module-setup-capabilities");
    const steps = this.listEl.querySelector<HTMLElement>(".molbio-module-setup-panel");
    const scroll = { choices: choices?.scrollTop ?? 0, steps: steps?.scrollTop ?? 0, view: steps?.getAttribute("data-setup-recipe") ?? steps?.getAttribute("data-setup-view") ?? "" };
    for (const details of Array.from(this.listEl.querySelectorAll<HTMLDetailsElement>("details[data-module-id]"))) {
      const id = details.getAttribute("data-module-id") ?? "";
      if (details.open) this.openSettings.add(id);
      else this.openSettings.delete(id);
    }
    const advancedNow = this.listEl.querySelector<HTMLDetailsElement>(".molbio-module-setup-panel[data-setup-recipe] > details.molbio-module-setup-advanced");
    if (advancedNow) {
      const id = advancedNow.parentElement?.getAttribute("data-setup-recipe") ?? "";
      if (advancedNow.open) this.openAdvanced.add(id);
      else this.openAdvanced.delete(id);
    }
    for (const details of Array.from(this.listEl.querySelectorAll<HTMLDetailsElement>(".molbio-module-card--recipe[data-recipe-id] > details.molbio-module-recipe-more"))) {
      const id = details.parentElement?.getAttribute("data-recipe-id") ?? "";
      if (details.open) this.openRecipeMore.add(id);
      else this.openRecipeMore.delete(id);
    }
    this.renderContents();
    this.fitBodyToRows();
    // The rows keep their place; the steps keep theirs while the same view is showing (a new view starts at the top).
    const choices2 = this.listEl.querySelector<HTMLElement>(".molbio-module-setup-capabilities");
    const steps2 = this.listEl.querySelector<HTMLElement>(".molbio-module-setup-panel");
    if (choices2 && scroll.choices > 0) choices2.scrollTop = scroll.choices;
    if (steps2 && scroll.steps > 0 && (steps2.getAttribute("data-setup-recipe") ?? steps2.getAttribute("data-setup-view") ?? "") === scroll.view) steps2.scrollTop = scroll.steps;
    // A filter chip is redrawn with the list: focus stays on the same filter.
    const chip = filterKey ? this.contentEl.querySelector<HTMLElement>(`[data-module-filter="${filterKey}"]`) : null;
    chip?.focus({ preventScroll: true });
    if (chip) this.keepInView(chip, shownBefore);
    const onRunCancel = !!key?.startsWith("run-cancel-");
    if (!onRunCancel && !onStepHeading) this.focusOrigin = undefined;
    // An unkeyed text field never falls back to a button in its step.
    if (!key && !(step && (active?.tagName === "BUTTON" || onStepHeading))) return;
    const find = (name: string) => Array.from(this.contentEl.querySelectorAll<HTMLElement>("[data-setup-action]"))
      .find((element) => element.getAttribute("data-setup-action") === name);
    let target: HTMLElement | null | undefined = key ? find(key) : undefined;
    // When a run's Cancel goes, restore the starter or fall back within its step.
    if (!target && onRunCancel) target = this.focusOrigin ? find(this.focusOrigin) : undefined;
    // A vanished on/off control leaves focus on the body, so Enter cannot toggle or run a neighbour.
    const allowStepFallback = step && !key?.startsWith("enable-") && !key?.startsWith("disable-");
    if (!target && allowStepFallback && !onRunCancel && !onStepHeading) {
      // A Copy or Set up with my AI button is never a fallback: a second Enter would copy something the person did not choose.
      const free = 'button:enabled:not([data-setup-action^="copy-"]):not([data-setup-action^="setup-ai-"])';
      target = this.contentEl.querySelector<HTMLButtonElement>(`[data-setup-step="${step}"] ${free}, [data-setup-step="${step}"] ~ li ${free}`);
      if (key && target?.getAttribute("data-setup-action")?.startsWith("run-cancel-")) this.focusOrigin = key;
    }
    if (allowStepFallback && (!target || target.matches(":disabled"))) {
      const origin = this.focusOrigin ? find(this.focusOrigin) : undefined;
      // A helper's Install key can return as Reinstall helper.
      if (key && !onRunCancel && !key.startsWith("install-")) this.focusOrigin = key;
      if (origin && !origin.matches(":disabled")) target = origin;
      else {
        const currentStep = this.contentEl.querySelector(`[data-setup-step="${step}"]`);
        target = currentStep?.querySelector<HTMLElement>('button:enabled[data-setup-action^="run-cancel-"]')
          ?? currentStep?.querySelector("h5");
        if (target?.tagName === "H5") target.tabIndex = -1;
      }
    }
    // The control the person was on keeps its place: focusing it again must not scroll the columns restored above.
    const same = !!key && target === find(key);
    target?.focus(same ? { preventScroll: true } : undefined);
    // The redraw can push the same control below the fold (an error line added above it): that, unlike a half-hidden row left as it was, is scrolled into view.
    // A choice row the person clicked keeps its place even half-hidden; any other control must end clear, also when it was already under the fade.
    if (same && target) this.keepInView(target, target.hasAttribute("data-setup-capability") ? shownBefore : undefined);
    if (caret && target?.tagName === "INPUT") try { (target as HTMLInputElement).setSelectionRange(caret[0], caret[1]); } catch { /* not a text field */ }
  }

  private renderRecipes(parent: HTMLElement): void {
    const recipes = moduleRecipeCatalog();
    if (!this.selectedRecipeId || !recipes.some((recipe) => recipe.id === this.selectedRecipeId)) {
      this.selectedRecipeId = recipes[0]?.id ?? null;
    }
    const installed = new Set(this.getModules().map((config) => config.id));
    for (const recipe of recipes) {
      this.renderRecipeCard(parent, recipe, installed.has(recipe.id));
    }
  }

  private renderRecipeCard(parent: HTMLElement, recipe: ModuleRecipe, installed: boolean): void {
    const card = parent.createDiv({
      cls: "molbio-module-card molbio-module-card--recipe",
      attr: {
        role: "button",
        tabindex: "0",
        "aria-pressed": String(recipe.id === this.selectedRecipeId),
        "aria-label": `Select starter adapter ${recipe.label}`,
      },
    });
    card.toggleClass("is-active", recipe.id === this.selectedRecipeId);
    card.setAttribute("data-recipe-id", recipe.id);
    const header = card.createDiv({ cls: "molbio-module-card-header" });
    const title = header.createDiv({ cls: "molbio-module-title" });
    const icon = title.createSpan({ cls: "molbio-module-icon" });
    setIcon(icon, recipe.kind === "msa" ? "align-center" : recipe.kind === "report" ? "file-text" : "search");
    const copy = title.createDiv();
    copy.createEl("h4", { text: recipe.label });
    copy.createEl("p", { text: recipe.description });
    const badges = header.createDiv({ cls: "molbio-module-badges" });
    badges.createSpan({ cls: "molbio-module-badge", text: recipe.config.toolClass ?? recipe.kind.toUpperCase() });
    badges.createSpan({ cls: "molbio-module-badge", text: installed ? "Installed" : "Draft" });
    badges.createSpan({ cls: "molbio-module-badge molbio-module-badge--selected", text: "Selected" }).hidden = recipe.id !== this.selectedRecipeId;

    // A recipe card is its name, one line and its actions; the command and its files open on demand.
    const more = card.createEl("details", { cls: "molbio-module-recipe-more" });
    more.createEl("summary", { text: "Command, input and output" });
    more.open = this.openRecipeMore.has(recipe.id);
    const meta = more.createEl("dl", { cls: "molbio-module-meta" });
    this.detail(meta, "Command", recipe.config.commandPath);
    this.detail(meta, "Args", recipe.config.args.join(" "));
    this.detail(meta, "Input", `${recipe.config.inputBinding?.mode ?? "file"} · ${recipe.config.inputFormat}`);
    this.detail(meta, "Output", `${recipe.config.outputBinding?.mode ?? "stdout"} · ${recipe.config.outputFormat}`);
    this.detail(meta, "Report", recipe.config.reportKind ?? recipe.config.toolClass ?? recipe.config.kind);
    this.detail(meta, "Timeout", `${recipe.config.timeoutMs} ms`);

    const actions = card.createDiv({ cls: "molbio-module-actions" });
    this.opener(this.actionButton(actions, installed ? "Edit Draft" : "Open Draft", "pencil", () => {
      this.selectedRecipeId = recipe.id;
      const current = this.getModules().find((config) => config.id === recipe.id) ?? recipe.config;
      this.openConfigEditor(current);
    }, "normal", installed ? "Edit" : "Open"), `recipe-${recipe.id}`);
    this.actionButton(actions, "Copy Prompt", "bot", () => void this.copyRecipePrompt(recipe), "normal", "Copy");
    // The choice is marked in place, so focus and the scroll position of the column stay where they are.
    const selectRecipe = () => {
      this.selectedRecipeId = recipe.id;
      for (const other of Array.from(parent.querySelectorAll<HTMLElement>(".molbio-module-card--recipe"))) {
        const chosen = other.getAttribute("data-recipe-id") === recipe.id;
        other.toggleClass("is-active", chosen);
        other.setAttribute("aria-pressed", String(chosen));
        const mark = other.querySelector<HTMLElement>(".molbio-module-badge--selected");
        if (mark) mark.hidden = !chosen;
      }
    };
    card.addEventListener("click", (event) => {
      if ((event.target as HTMLElement).closest("button, details")) return;
      selectRecipe();
    });
    card.addEventListener("keydown", (event: KeyboardEvent) => {
      if (event.target !== card) return;
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      selectRecipe();
    });
  }

  private activeVaultRoot(): string | undefined {
    const adapter = this.app.vault.adapter as typeof this.app.vault.adapter & { getBasePath?: () => string };
    return typeof adapter.getBasePath === "function" ? adapter.getBasePath() : undefined;
  }

  private renderAgentDrafts(): void {
    const configs = this.getModules().filter((config) => !!config.agentDraft);
    configs.sort((a, b) => {
      if (a.agentDraft?.draftId === this.selectedDraftId) return -1;
      if (b.agentDraft?.draftId === this.selectedDraftId) return 1;
      return (b.agentDraft?.submittedAt ?? "").localeCompare(a.agentDraft?.submittedAt ?? "");
    });
    if (configs.length === 0) {
      this.listEl.createDiv({ cls: "molbio-module-empty" }).createEl("p", {
        text: "No drafts from agents yet. A draft stays off until you review it.",
      });
      return;
    }
    for (const config of configs) {
      const review = getLocalModuleAgentDraftReview(config, { vaultRoot: this.activeVaultRoot() });
      if (!review) continue;
      const card = this.listEl.createDiv({ cls: "molbio-module-card molbio-module-card--agent-draft" });
      card.toggleClass("is-selected", review.draftId === this.selectedDraftId);
      card.toggleClass("is-disabled", review.status !== "approved");
      const header = card.createDiv({ cls: "molbio-module-card-header" });
      const title = header.createDiv({ cls: "molbio-module-title" });
      const icon = title.createSpan({ cls: "molbio-module-icon" });
      setIcon(icon, "shield-alert");
      const copy = title.createDiv();
      copy.createEl("h4", { text: config.label });
      copy.createEl("p", { text: config.description });
      const badges = header.createDiv({ cls: "molbio-module-badges" });
      badges.createSpan({ cls: "molbio-module-badge", text: config.toolClass ?? config.kind.toUpperCase() });
      badges.createSpan({
        cls: `molbio-module-badge molbio-module-badge--${review.status === "approved" ? "safe" : "disabled"}`,
        text: review.status,
      });

      const meta = card.createEl("dl", { cls: "molbio-module-meta" });
      this.detail(meta, "Draft id", review.draftId);
      this.detail(meta, "Executable", config.commandPath || "Not configured");
      this.detail(meta, "Arguments", JSON.stringify(config.args));
      this.detail(meta, "Probe arguments", JSON.stringify(config.probeArgs ?? ["--version"]));
      this.detail(meta, "Input", `${config.inputBinding?.mode ?? "file"} · ${config.inputFormat}${config.inputBinding?.filename ? ` · ${config.inputBinding.filename}` : ""}`);
      this.detail(meta, "Output", `${config.outputBinding?.mode ?? "stdout"} · ${config.outputFormat}${config.outputBinding?.filename ? ` · ${config.outputBinding.filename}` : ""}`);
      this.detail(meta, "Required output headers", (config.requiredOutputHeaders ?? []).join(", ") || "Not specified");
      this.detail(meta, "Timeout", `${config.timeoutMs} ms`);
      this.detail(meta, "Probe result", review.probeResult
        ? `${review.probeResult.ok ? "Passed" : "Failed"} · ${review.probeResult.message}`
        : "Not run.");
      if (review.status === "pending") {
        this.detail(meta, "Approval", "Runs the program now with a test input and your file and network access. Passing both checks enables it for agents.");
      }
      if (review.fixtureTestResult) {
        this.detail(meta, "Fixture test", `${review.fixtureTestResult.ok ? "Passed" : "Failed"} · ${review.fixtureTestResult.message}`);
      }
      if (review.validationErrors.length > 0) {
        this.detail(meta, "Validation errors", review.validationErrors.join("; "));
      }
      if (config.environmentAllowlist?.length) {
        this.detail(meta, "Requested environment", config.environmentAllowlist.join(", "));
      }

      const actions = card.createDiv({ cls: "molbio-module-actions" });
      // Approve and Reject act on the review shown on this card. Another
      // window may change the draft before either is clicked.
      const ticket = localModuleAgentDraftReviewTicket(config);
      if (review.status === "pending" && ticket) {
        const approve = this.actionButton(actions, "Approve", "shield-check", () => void this.approveAgentDraft(ticket));
        approve.disabled = review.validationErrors.length > 0;
        if (review.validationErrors.length > 0) approve.setAttribute("aria-description", "Fix validation errors before approval.");
        this.actionButton(actions, "Reject", "ban", () => void this.rejectAgentDraft(ticket), "danger", "Reject");
      } else if (review.status === "changed-since-approval") {
        this.opener(this.actionButton(actions, "Review changes", "pencil", () => this.openConfigEditor(config), "normal", "Edit"), `draft-${config.id}`);
      } else if (review.status === "rejected") {
        this.actionButton(actions, "Delete draft", "trash", () => void this.deleteModule(config.id), "danger", "Delete");
      } else {
        this.opener(this.actionButton(actions, "Edit", "pencil", () => this.openConfigEditor(config), "normal", "Edit"), `draft-${config.id}`);
      }
      const activeRun = this.activeModuleRuns.get(config.id);
      if (activeRun) {
        for (const button of Array.from(actions.querySelectorAll("button"))) {
          this.setModuleRunActionBusy(button, activeRun);
        }
        this.renderModuleRunState(actions, config, activeRun);
      }
    }
  }

  /**
   * Approve one pending agent draft. Every await (probe, settings save, fixture
   * test) can let another window reject, edit, approve or delete the draft, or
   * an agent resubmit it. After each one the draft must still be the pending
   * draft at the review generation this approval started from, and each write
   * is a compare-and-set on the current record, never the stale snapshot.
   */
  private async approveAgentDraft(ticket: LocalModuleAgentDraftReviewTicket): Promise<void> {
    const session = this.captureModalSession();
    const vaultRoot = this.activeVaultRoot();
    const initial = findCurrentLocalModuleAgentDraft(this.getModules(), ticket);
    const review = initial ? getLocalModuleAgentDraftReview(initial, { vaultRoot }) : null;
    if (!initial || !review || review.status !== "pending") {
      notify.warn("This module draft changed state. Review the current draft before approving it.");
      this.render();
      return;
    }
    if (review.validationErrors.length > 0) {
      notify.warn(review.validationErrors.join("; "));
      this.render();
      return;
    }
    const candidate = { ...initial, enabled: true, agentEnabled: true };
    const probe = await this.startModuleRun(initial.id, "probe", (signal) =>
      probeLocalModuleCommand(candidate, undefined, { signal, vaultRoot }));
    if (!probe || !this.isModalSessionCurrent(session)) return;
    if (!findCurrentLocalModuleAgentDraft(this.getModules(), ticket)) {
      this.warnAgentDraftChanged("while its probe was running");
      return;
    }
    const probeResult = {
      ok: probe.ok,
      status: probe.status,
      checkedAt: probe.checkedAt,
      message: probe.message,
      ...(probe.version ? { version: probe.version } : {}),
      ...(probe.command ? { command: probe.command } : {}),
      ...(probe.durationMs === undefined ? {} : { durationMs: probe.durationMs }),
      ...(probe.errorCode ? { errorCode: probe.errorCode } : {}),
    };
    let probeEvidence: LocalModuleConfig | undefined;
    if (probe.ok && probe.attestation) {
      try {
        probeEvidence = recordLocalModuleApprovalEvidence(candidate, "probe", probe.checkedAt, probe.attestation, { vaultRoot });
      } catch (error) {
        notify.warn(error instanceof Error ? error.message : String(error));
        this.render();
        return;
      }
    }
    const probeSaved = await this.commitAgentDraft(ticket, (latest) => ({
      ...latest,
      ...(probeEvidence ? { approval: probeEvidence.approval } : {}),
      enabled: false,
      agentEnabled: false,
      lastHealthCheck: probe,
      agentDraft: { ...latest.agentDraft!, probeResult },
      updatedAt: new Date().toISOString(),
    }));
    if (!probeSaved) {
      this.warnAgentDraftChanged("while its probe was running");
      return;
    }
    if (!this.isModalSessionCurrent(session)) return;
    this.render();
    if (!probe.ok || !probeEvidence) {
      notify.warn(probe.message);
      return;
    }

    let fixture;
    try {
      fixture = buildLocalModuleFixture(candidate);
    } catch (error) {
      await this.saveAgentDraftFixtureFailure(ticket, error instanceof Error ? error.message : String(error));
      return;
    }
    if (!findCurrentLocalModuleAgentDraft(this.getModules(), ticket)) {
      this.warnAgentDraftChanged("before its fixture test started");
      return;
    }
    const guideScanReference = guideScanReferenceForConfig(probeEvidence);
    let guideScanIndexSnapshot: GuideScanIndexSnapshot | undefined;
    const result = await this.startModuleRun(initial.id, "fixture-test", async (signal) => {
      if (guideScanReference) guideScanIndexSnapshot = await captureGuideScanIndexSnapshot(guideScanReference, signal);
      const runResult = await runLocalModuleCommand(probeEvidence, fixture.input, { purpose: "fixture-test", signal, vaultRoot });
      if (runResult.ok && guideScanIndexSnapshot) await assertGuideScanIndexSnapshotCurrent(guideScanIndexSnapshot);
      return runResult;
    });
    if (!result || !this.isModalSessionCurrent(session)) return;
    if (!findCurrentLocalModuleAgentDraft(this.getModules(), ticket)) {
      this.warnAgentDraftChanged("while its fixture test was running");
      return;
    }
    let fixtureValidation = result.ok
      ? validateLocalModuleFixtureOutput(fixture, result.outputText, { ...candidate, lastHealthCheck: probe })
      : { ok: false, errors: result.errors, summary: result.errors.join("; ") || "Fixture test failed." };
    const fixturePassed = result.ok && fixtureValidation.ok;
    const fixtureMessage = fixtureValidation.summary || fixtureValidation.errors.join("; ") || "Fixture test failed.";
    if (!fixturePassed) {
      const failedResult = {
        ok: false,
        completedAt: result.completedAt,
        message: fixtureMessage,
        ...(result.errorCode ? { errorCode: result.errorCode } : {}),
      };
      const failureSaved = await this.commitAgentDraft(ticket, (latest) => ({
        ...latest,
        agentDraft: { ...latest.agentDraft!, fixtureTestResult: failedResult },
        lastRun: {
          status: result.status,
          ranAt: result.completedAt,
          durationMs: result.durationMs,
          message: fixtureMessage,
          errorCode: result.errorCode,
          attestation: result.attestation,
        },
      }));
      if (!failureSaved) {
        this.warnAgentDraftChanged("while its fixture test was running");
        return;
      }
      if (this.isModalSessionCurrent(session)) {
        notify.warn(fixtureMessage);
        this.render();
      }
      return;
    }

    try {
      let approvedLabel = initial.label;
      // Approve the record that is current now; the compare-and-set refuses
      // it if the review moved on since the fixture test finished.
      const approvedSaved = await this.commitAgentDraft(ticket, (latest) => {
        const approved = approveLocalModuleAgentDraft(latest, {
          probe,
          fixtureTest: {
            ...result,
            ...(guideScanIndexSnapshot ? { fixtureEvidence: guideScanIndexFixtureEvidence(guideScanIndexSnapshot) } : {}),
          },
          fixtureSummary: fixtureMessage,
        }, { vaultRoot });
        approvedLabel = approved.label;
        return {
          ...approved,
          lastHealthCheck: probe,
          lastRun: {
            status: "succeeded" as const,
            ranAt: result.completedAt,
            durationMs: result.durationMs,
            message: fixtureMessage,
            attestation: result.attestation,
          },
          updatedAt: new Date().toISOString(),
        };
      });
      if (!approvedSaved) {
        this.warnAgentDraftChanged("while its fixture test was running");
        return;
      }
      if (this.isModalSessionCurrent(session)) {
        notify.ok(`Approved ${approvedLabel}. It is now available to MCP agents.`);
        this.render();
      }
    } catch (error) {
      notify.warn(error instanceof Error ? error.message : String(error));
      this.render();
    }
  }

  /**
   * Compare-and-set one draft review: check that the ticket's draft is still
   * current and assign the new settings without yielding in between, so no
   * other window, editor or bridge request can slip a change past the check.
   * The await only persists the already-assigned settings.
   */
  private async commitAgentDraft(
    ticket: LocalModuleAgentDraftReviewTicket,
    update: (current: LocalModuleConfig) => LocalModuleConfig,
  ): Promise<boolean> {
    const next = replaceCurrentLocalModuleAgentDraft(this.getModules(), ticket, update);
    if (!next) return false;
    await this.setModules(next);
    return true;
  }

  private warnAgentDraftChanged(when: string): void {
    notify.warn(`This module draft changed ${when}. No approval was added. Review the current draft.`);
    this.render();
  }

  private async saveAgentDraftFixtureFailure(ticket: LocalModuleAgentDraftReviewTicket, message: string): Promise<void> {
    const fixtureTestResult = {
      ok: false,
      completedAt: new Date().toISOString(),
      message,
    };
    const saved = await this.commitAgentDraft(ticket, (target) => ({
      ...target,
      agentDraft: { ...target.agentDraft!, fixtureTestResult },
    }));
    if (!saved) {
      this.warnAgentDraftChanged("before its fixture test started");
      return;
    }
    notify.warn(message);
    this.render();
  }

  private async rejectAgentDraft(ticket: LocalModuleAgentDraftReviewTicket): Promise<void> {
    let rejectedLabel = "";
    const saved = await this.commitAgentDraft(ticket, (target) => {
      rejectedLabel = target.label;
      return {
        ...target,
        enabled: false,
        agentEnabled: false,
        approval: undefined,
        updatedAt: new Date().toISOString(),
        agentDraft: {
          ...target.agentDraft!,
          status: "rejected" as const,
          reviewGeneration: target.agentDraft!.reviewGeneration + 1,
          approvedConfigSha256: undefined,
          rejectedAt: new Date().toISOString(),
        },
      };
    });
    if (!saved) {
      notify.warn("This module draft changed state in another window. Nothing was rejected. Review the current draft.");
      this.render();
      return;
    }
    notify.ok(`Rejected ${rejectedLabel}.`);
    this.render();
  }

  private renderModuleCard(moduleConfig: LocalModuleConfig): void {
    const normalized = normalizeLocalModuleConfig(moduleConfig);
    const card = this.listEl.createDiv({ cls: "molbio-module-card" });
    const header = card.createDiv({ cls: "molbio-module-card-header" });
    const title = header.createDiv({ cls: "molbio-module-title" });
    const icon = title.createSpan({ cls: "molbio-module-icon" });
    setIcon(icon, normalized.toolClass === "msa" ? "align-center" : normalized.toolClass === "motif-scan" ? "scan-search" : normalized.kind === "export" ? "download" : "terminal");
    const copy = title.createDiv();
    copy.createEl("h4", { text: normalized.label });
    copy.createEl("p", { text: normalized.description });
    const badges = header.createDiv({ cls: "molbio-module-badges" });
    badges.createSpan({ cls: "molbio-module-badge", text: normalized.toolClass ?? normalized.kind.toUpperCase() });
    const statusBadge = badges.createSpan({ cls: "molbio-module-badge" });
    const agentBadge = badges.createSpan({ cls: "molbio-module-badge", text: "Agent · verified" });

    const statusMeta = card.createEl("dl", {
      cls: "molbio-module-meta molbio-module-meta--status",
      attr: { "aria-live": "polite" },
    });

    const actions = card.createDiv({ cls: "molbio-module-actions" });
    const toggle = this.actionButton(actions, "Approve", "shield-check", () => void this.toggleModule(
      normalized.id,
      toggle.getAttribute("data-module-toggle-intent") === "disable" ? "disable" : "approve",
    ));
    this.opener(this.actionButton(actions, "Edit", "pencil", () => this.openConfigEditor(normalized)), `module-${normalized.id}`);
    const probe = this.actionButton(actions, "Probe", "activity", () => void this.probeModule(normalized.id));
    const test = this.actionButton(actions, "Test Adapter", "flask-conical", () => void this.testModule(normalized.id), "normal", "Test");
    this.actionButton(actions, "Export JSON", "copy", () => void this.copyModuleJson(normalized), "normal", "JSON");
    const deleteLabel = this.armedDeleteId === normalized.id ? "Confirm Delete" : "Delete";
    this.actionButton(actions, deleteLabel, "trash", () => void this.deleteModule(normalized.id), "danger", this.armedDeleteId === normalized.id ? "Confirm" : "Delete");
    const activeRun = this.activeModuleRuns.get(normalized.id);
    if (activeRun) {
      this.setModuleRunActionBusy(probe, activeRun);
      this.setModuleRunActionBusy(test, activeRun);
      this.renderModuleRunState(actions, normalized, activeRun);
    }

    // The last probe and test stay in view (Health is about them); the command and its settings open on
    // demand, as on a recipe card, and stay open when the card is redrawn after a run.
    if (normalized.lastHealthCheck || normalized.lastRun) {
      const history = card.createEl("dl", { cls: "molbio-module-meta molbio-module-meta--history" });
      if (normalized.lastHealthCheck) this.detail(history, "Last probe", compactModuleText(normalized.lastHealthCheck.message));
      if (normalized.lastRun) this.detail(history, "Last fixture test", compactModuleText(normalized.lastRun.message));
    }
    const more = card.createEl("details", { cls: "molbio-module-recipe-more", attr: { "data-module-id": normalized.id } });
    more.open = this.openSettings.has(normalized.id);
    more.createEl("summary", { text: "Command and settings" });
    const meta = more.createEl("dl", { cls: "molbio-module-meta" });
    this.detail(meta, "Command", normalized.commandPath || "Not configured");
    this.detail(meta, "Args", normalized.args.length > 0 ? normalized.args.join(" ") : "(none)");
    this.detail(meta, "I/O", `${normalized.inputBinding?.mode ?? "file"} ${normalized.inputFormat} → ${normalized.outputBinding?.mode ?? "stdout"} ${normalized.outputFormat}`);
    if (normalized.requiredOutputHeaders?.length) this.detail(meta, "Required output headers", normalized.requiredOutputHeaders.join(", "));
    this.detail(meta, "Report", normalized.reportKind ?? normalized.toolClass ?? normalized.kind);
    if ((normalized.capabilities ?? []).length > 0) this.detail(meta, "Capabilities", (normalized.capabilities ?? []).join(", "));
    this.detail(meta, "Requested env", (normalized.environmentAllowlist ?? []).length > 0
      ? (normalized.environmentAllowlist ?? []).join(", ")
      : "None");
    this.detail(meta, "Timeout", `${normalized.timeoutMs} ms`);
    const parts: ModuleCardStatusParts = { card, statusBadge, agentBadge, statusMeta, toggle };
    const entry = this.displayStatusEntry(normalized);
    this.fillModuleCardStatus(parts, normalized, entry?.display ?? null, entry ? !entry.fresh : false);
    if (entry?.fresh) return;
    // A cold or expired card never hashes executables or runs codesign on the
    // render path. An unchanged configuration keeps its last status while it
    // refreshes; a changed one shows "Checking". Both fill in when the async
    // check ends.
    void this.requestDisplayStatus(normalized).then((display) => {
      if (!display || !card.isConnected) return;
      this.fillModuleCardStatus(parts, normalized, display);
    });
  }

  /**
   * Status-dependent parts of a card. The card shell renders immediately;
   * these update in place so a resolving check never rebuilds the card or
   * moves keyboard focus.
   */
  private fillModuleCardStatus(
    parts: ModuleCardStatusParts,
    normalized: LocalModuleConfig,
    display: ModuleManagerDisplayStatus | null,
    refreshing = false,
  ): void {
    const { card, statusBadge, agentBadge, statusMeta, toggle } = parts;
    const toggleLabel = toggle.querySelector("span:last-child");
    statusMeta.empty();
    if (!display) {
      // Keep the persisted intent as the visible label so the button does not
      // change width when the check resolves; it stays inert until then.
      const likelyActive = normalized.enabled && !!normalized.approval?.localApprovedAt;
      card.setAttribute("data-module-display-status", "checking");
      card.toggleClass("is-disabled", !likelyActive);
      statusBadge.className = "molbio-module-badge molbio-module-badge--checking";
      statusBadge.setText("Checking…");
      agentBadge.hidden = true;
      this.detail(statusMeta, "Status", "Checking the tool and its approval…");
      this.detail(statusMeta, "Approval", "Checking…");
      this.detail(statusMeta, "Execution files", "Checking…");
      toggleLabel?.setText(likelyActive ? "Disable" : "Approve");
      toggle.setAttribute("aria-label", likelyActive ? "Disable" : "Approve");
      toggle.setAttribute("data-module-toggle-intent", likelyActive ? "disable" : "approve");
      toggle.disabled = true;
      toggle.setAttribute("aria-disabled", "true");
      toggle.setAttribute("aria-busy", "true");
      return;
    }
    const { validation, health, readiness, locallyActive } = display;
    const needsReview = normalized.enabled && validation.securityStatus === "safe" && !locallyActive;
    card.setAttribute("data-module-display-status", refreshing ? "refreshing" : "ready");
    card.toggleClass("is-disabled", !locallyActive);
    statusBadge.className = `molbio-module-badge molbio-module-badge--${needsReview ? "disabled" : validation.securityStatus}`;
    statusBadge.setText(needsReview ? "Needs review" : moduleStatusLabel(validation.securityStatus));
    agentBadge.hidden = !display.agentExposed;
    this.detail(statusMeta, "Status", needsReview ? "Review required before running" : compactModuleText(health.message));
    this.detail(statusMeta, "Approval", `Last verified: ${moduleApprovalReadinessLabel(readiness, normalized.agentEnabled)}`);
    this.detail(statusMeta, "Execution files", readiness.currentAttestation
      ? `${readiness.currentAttestation.executionManifest.closure.length} attested files · ${readiness.currentAttestation.executionManifest.containmentPolicyVersion}`
      : "Not attested");
    if (validation.errors.length > 0) this.detail(statusMeta, "Errors", compactModuleText(validation.errors.join("; ")));
    if (validation.warnings.length > 0) this.detail(statusMeta, "Warnings", compactModuleText(validation.warnings.join("; ")));
    const label = locallyActive ? "Disable" : "Approve";
    toggle.setAttribute("data-module-toggle-intent", locallyActive ? "disable" : "approve");
    toggleLabel?.setText(label);
    toggle.setAttribute("aria-label", label);
    toggle.setAttribute("aria-description", label);
    toggle.setAttribute("data-full-text", label);
    const iconEl = toggle.querySelector<HTMLElement>(".molbio-module-action-icon");
    if (iconEl) {
      iconEl.empty();
      setIcon(iconEl, locallyActive ? "pause" : "shield-check");
    }
    if (refreshing) {
      // The label stays put; the action waits for the current check.
      toggle.disabled = true;
      toggle.setAttribute("aria-disabled", "true");
      toggle.setAttribute("aria-busy", "true");
      return;
    }
    toggle.removeAttribute("aria-busy");
    toggle.disabled = false;
    toggle.removeAttribute("aria-disabled");
  }

  private renderEmpty(): void {
    const empty = this.listEl.createDiv({ cls: "molbio-module-empty" });
    if (this.activeTab === "health") {
      // Health lists a module that has a problem, has a program (agent drafts aside), is on or has been tested.
      // So it is empty when there are no modules, when the modules have no program yet, or when they are agent drafts.
      empty.addClass("molbio-module-empty--health");
      empty.createEl("h4", { text: "No modules to check yet." });
      const modules = this.getModules();
      const drafts = modules.filter((m) => m.agentDraft).length;
      const unset = modules.length - drafts;
      const lines = ["Enabled modules and those with programs, test results, or problems appear here."];
      if (modules.length === 0) lines.push("Set up a module, then test it from its card here.");
      if (unset > 0) lines.push(unset === 1 ? "1 module has no program yet: choose one under Available." : `${unset} modules have no program yet: choose them under Available.`);
      if (drafts > 0) lines.push(drafts === 1 ? "1 agent draft waits under Installed, in To review." : `${drafts} agent drafts wait under Installed, in To review.`);
      // One paragraph per line, so each line stays short; one child, so the column gap stays as it was.
      const copy = empty.createDiv();
      for (const line of lines) copy.createEl("p", { text: line });
      this.actionButton(empty, "Set up a module", "wrench", () => {
        this.activeTab = "setup";
        this.render();
        // The button was removed with the list: keyboard focus goes to the tab that took its place.
        this.contentEl.querySelector<HTMLElement>('.molbio-module-tab[aria-selected="true"]')?.focus();
      });
      return;
    }
    empty.createEl("h4", { text: "Nothing here yet." });
    empty.createEl("p", {
      text: this.activeTab === "msa"
        ? "Add an aligner with the buttons above. The built-in aligner works without one."
        : this.activeTab === "agent"
          ? "A module appears here after you test it and approve it for agents. Agents cannot see or run it before then."
          : "Use the buttons above to add a module, or open Available.",
    });
  }

  private modulesForTab(): LocalModuleConfig[] {
    const modules = this.getModules();
    if (this.activeTab === "installed") return modules;
    if (this.activeTab === "msa") return modules.filter((m) => m.kind === "msa" || m.toolClass === "msa");
    if (this.activeTab === "analysis") return modules.filter((m) => m.kind === "analysis" || m.kind === "report" || m.kind === "export");
    if (this.activeTab === "agent") return modules.filter((moduleConfig) =>
      this.cachedDisplayStatus(normalizeLocalModuleConfig(moduleConfig))?.agentExposed === true);
    // Changed programs await a first probe; drafts keep the base Health membership.
    return modules.filter((m) => !validateLocalModuleConfig(m, { vaultRoot: this.activeVaultRoot() }).ok || m.lastHealthCheck != null || m.enabled || (!m.agentDraft && m.commandPath));
  }

  private introText(tab: ModuleManagerTab): string {
    if (tab === "agent") return "Modules you have approved for agents to find and run.";
    if (tab === "drafts") return "Module drafts that agents have sent for your review.";
    return "";
  }

  private getModules(): LocalModuleConfig[] {
    return (this.plugin.settings.moduleConfigs ?? []).map((config) => normalizeLocalModuleConfig(config));
  }

  private async setModules(modules: LocalModuleConfig[]): Promise<void> {
    this.plugin.settings.moduleConfigs = modules.map((config) => normalizeLocalModuleConfig(config));
    this.invalidateDisplayStatus();
    await this.plugin.saveSettings();
  }

  /**
   * Last display status for this exact configuration and whether it is still
   * fresh. Reads memory only; never checks files or starts a process.
   */
  private displayStatusEntry(config: LocalModuleConfig): { display: ModuleManagerDisplayStatus; fresh: boolean } | null {
    const existing = this.moduleDisplayStatus.get(config.id);
    if (!existing || existing.snapshotKey !== localModuleConfigSnapshotKey(config)) return null;
    const fresh = existing.generation === this.displayStatusGeneration
      && Date.now() - existing.checkedAt < MODULE_DISPLAY_STATUS_TTL_MS;
    return { display: existing, fresh };
  }

  /** Fresh display status for this exact configuration, or null. */
  private cachedDisplayStatus(config: LocalModuleConfig): ModuleManagerDisplayStatus | null {
    const entry = this.displayStatusEntry(config);
    return entry?.fresh ? entry.display : null;
  }

  /**
   * One display check per configuration: concurrent cards, tab switches and
   * rerenders of the same snapshot share a single in-flight check. Hashing
   * and code-signature reads run asynchronously; nothing here authorizes
   * execution.
   */
  private requestDisplayStatus(config: LocalModuleConfig): Promise<ModuleManagerDisplayStatus | null> {
    const snapshotKey = localModuleConfigSnapshotKey(config);
    const pending = this.pendingDisplayStatus.get(config.id);
    if (pending?.snapshotKey === snapshotKey) return pending.promise;
    const session = this.captureModalSession();
    const generation = this.displayStatusGeneration;
    const promise = (async (): Promise<ModuleManagerDisplayStatus | null> => {
      const options = { vaultRoot: this.activeVaultRoot() };
      const readiness = await localModuleApprovalReadinessAsync(config, options);
      const validation = validateLocalModuleConfig(config, options);
      const health = buildModuleHealthCheck(config, new Date().toISOString(), options);
      const locallyActive = config.enabled
        && readiness.configured
        && readiness.validated
        && readiness.attestationCurrent
        && readiness.probed
        && readiness.fixtureTested
        && readiness.localApproved;
      const agentExposed = locallyActive && config.agentEnabled && readiness.agentApproved;
      const display: ModuleManagerDisplayStatus = {
        snapshotKey,
        checkedAt: Date.now(),
        generation,
        validation,
        health,
        readiness,
        locallyActive,
        agentExposed,
      };
      if (!this.isModalSessionCurrent(session) || generation !== this.displayStatusGeneration) return null;
      this.moduleDisplayStatus.set(config.id, display);
      return display;
    })().catch(() => null).finally(() => {
      if (this.pendingDisplayStatus.get(config.id)?.promise === promise) this.pendingDisplayStatus.delete(config.id);
    });
    this.pendingDisplayStatus.set(config.id, { snapshotKey, promise });
    return promise;
  }

  /**
   * Mark every display status stale after a settings write. Stale entries
   * still label unchanged cards while they refresh; in-flight checks from the
   * previous generation cannot store results.
   */
  private invalidateDisplayStatus(): void {
    this.displayStatusGeneration++;
    this.pendingDisplayStatus.clear();
  }

  private async preparePreset(id: string): Promise<boolean> {
    const setup = moduleRecipeCatalog(undefined, this.setupOptions).find((recipe) => recipe.id === id)?.setup;
    return setup?.presetHelperId && !moduleSetupUnsupportedReason(setup, this.setupOptions.platform)
      ? (await installModulePresetHelper(setup.presetHelperId, this.setupOptions.helperRoot)).changed : false;
  }

  private async addMsaTemplates(): Promise<void> {
    const session = this.captureModalSession();
    const current = this.getModules();
    const ids = new Set(current.map((m) => m.id));
    const additions = builtinModuleRecipeConfigs(undefined, this.setupOptions).filter((m) => m.kind === "msa" && !ids.has(m.id));
    if (additions.length === 0) {
      notify.ok("MSA templates are already installed.");
      return;
    }
    for (const config of additions) {
      await this.preparePreset(config.id);
    }
    if (!this.isModalSessionCurrent(session)) return;
    const fresh = mergeMissingModuleRecipeDrafts(this.getModules(), additions);
    await this.setModules(fresh.merged);
    notify.ok(`Added ${fresh.added.length} MSA backend templates.`);
    this.activeTab = "msa";
    this.render();
  }

  private async addRecipeTemplates(): Promise<void> {
    const session = this.captureModalSession();
    const current = this.getModules();
    const { added } = mergeMissingModuleRecipeDrafts(current, builtinModuleRecipeConfigs(undefined, this.setupOptions));
    if (added.length === 0) {
      notify.ok("Recipe drafts are already installed.");
      return;
    }
    for (const config of added) {
      await this.preparePreset(config.id);
    }
    if (!this.isModalSessionCurrent(session)) return;
    const fresh = mergeMissingModuleRecipeDrafts(this.getModules(), added);
    await this.setModules(fresh.merged);
    notify.ok(`Added ${fresh.added.length} recipe drafts.`);
    this.activeTab = "recipes";
    this.render();
  }

  /**
   * `intent` is what the card's button said. Disabling is always allowed and
   * needs no check. Approving re-attests the exact configuration and
   * executable now, whatever the display status showed.
   */
  private async toggleModule(id: string, intent?: "approve" | "disable"): Promise<void> {
    const current = this.getModules().find((moduleConfig) => moduleConfig.id === id);
    if (!current) return;
    let replacement: LocalModuleConfig;
    try {
      const disable = intent === "disable"
        || (intent === undefined && isLocalModuleLocallyApproved(current, { vaultRoot: this.activeVaultRoot() }));
      replacement = disable
        ? revokeLocalModuleExecutionApproval(current)
        : {
          ...recordLocalModuleApprovalEvidence(current, "local-approve", undefined, undefined, { vaultRoot: this.activeVaultRoot() }),
          enabled: true,
          updatedAt: new Date().toISOString(),
        };
    } catch (error) {
      notify.warn(error instanceof Error ? error.message : String(error));
      return;
    }
    const modules = this.getModules().map((moduleConfig) => moduleConfig.id === id ? replacement : moduleConfig);
    this.cancelModuleRun(id);
    await this.setModules(modules);
    notify.ok(replacement.enabled ? `Locally approved ${replacement.label}.` : `Disabled ${replacement.label}; execution approvals revoked.`);
    this.render();
  }

  private async probeModule(id: string): Promise<ModuleManagerProbeOutcome | null> {
    const session = this.captureModalSession();
    const current = this.getModules().find((moduleConfig) => moduleConfig.id === id);
    if (!current) return null;
    const snapshotKey = localModuleConfigSnapshotKey(current);
    const health = await this.startModuleRun(id, "probe", (signal) =>
      probeLocalModuleCommand(current, undefined, { signal, vaultRoot: this.activeVaultRoot() }));
    if (!health) return null;
    if (!this.isModalSessionCurrent(session)) return null;
    const currentModules = this.getModules();
    const latest = currentModules.find((moduleConfig) => moduleConfig.id === id);
    if (!latest || localModuleConfigSnapshotKey(latest) !== snapshotKey) {
      notify.warn(`Adapter ${id} changed while the probe was running. Result discarded; probe the current adapter again.`);
      this.render();
      return null;
    }
    if (isLocalModuleVerificationCancelled(health)) return null;
    let approvedLatest = latest;
    if (health.ok) {
      try {
        approvedLatest = recordLocalModuleApprovalEvidence(latest, "probe", health.checkedAt, health.attestation, { vaultRoot: this.activeVaultRoot() });
      } catch (error) {
        notify.warn(error instanceof Error ? error.message : String(error));
        this.render();
        return null;
      }
    } else {
      approvedLatest = revokeFailedLocalModuleVerification(latest);
    }
    const modules = currentModules.map((moduleConfig) => moduleConfig.id === id
      ? { ...approvedLatest, lastHealthCheck: health, updatedAt: new Date().toISOString() }
      : moduleConfig);
    await this.setModules(modules);
    if (!this.isModalSessionCurrent(session)) return null;
    if (health.ok) notify.ok(health.message); else notify.warn(health.message);
    this.render();
    return { ok: health.ok, message: health.message, errorCode: health.errorCode };
  }

  private async testModule(id: string, options: { showResult?: boolean } = {}): Promise<ModuleManagerTestOutcome | null> {
    const session = this.captureModalSession();
    const moduleConfig = this.getModules().find((m) => m.id === id);
    if (!moduleConfig) return null;
    const validation = validateLocalModuleConfig(moduleConfig, { vaultRoot: this.activeVaultRoot() });
    if (!validation.ok) {
      notify.warn(validation.errors.join("; "));
      return { passed: false, message: validation.errors.join("; ") };
    }
    const normalized = validation.normalized ?? normalizeLocalModuleConfig(moduleConfig);
    let fixture: ReturnType<typeof buildLocalModuleFixture>;
    try {
      fixture = buildLocalModuleFixture(normalized);
    } catch (error) {
      notify.warn(error instanceof Error ? error.message : String(error));
      return { passed: false, message: error instanceof Error ? error.message : String(error) };
    }
    const snapshotKey = localModuleConfigSnapshotKey(normalized);
    const guideScanReference = guideScanReferenceForConfig(normalized);
    let guideScanIndexSnapshot: GuideScanIndexSnapshot | undefined;
    const result = await this.startModuleRun(id, "fixture-test", async (signal) => {
      if (guideScanReference) guideScanIndexSnapshot = await captureGuideScanIndexSnapshot(guideScanReference, signal);
      const runResult = await runLocalModuleCommand(normalized, fixture.input, { purpose: "fixture-test", signal, vaultRoot: this.activeVaultRoot() });
      if (runResult.ok && guideScanIndexSnapshot) await assertGuideScanIndexSnapshotCurrent(guideScanIndexSnapshot);
      return runResult;
    });
    if (!result) return null;
    if (!this.isModalSessionCurrent(session)) return null;
    const currentModules = this.getModules();
    const latest = currentModules.find((entry) => entry.id === id);
    if (!latest || localModuleConfigSnapshotKey(latest) !== snapshotKey) {
      notify.warn(`Adapter ${id} changed while the fixture test was running. Result discarded; test the current adapter again.`);
      this.render();
      return null;
    }
    if (isLocalModuleVerificationCancelled(result)) return null;
    let fixtureValidation: ReturnType<typeof validateLocalModuleFixtureOutput> | null = null;
    if (result.ok) {
      try {
        fixtureValidation = validateLocalModuleFixtureOutput(fixture, result.outputText, normalized);
      } catch (error) {
        fixtureValidation = {
          ok: false,
          errors: [error instanceof Error ? error.message : String(error)],
          summary: `${fixture.label} output could not be validated.`,
        };
      }
    }
    const fixturePassed = result.ok && fixtureValidation?.ok === true;
    const fixtureResult = fixturePassed
      ? result
      : result.ok
        ? {
          ...result,
          ok: false as const,
          status: "failed" as const,
          errors: fixtureValidation?.errors ?? ["Fixture output validation failed."],
          errorCode: "MODULE_FIXTURE_OUTPUT_INVALID",
        }
        : result;
    let approvedLatest = latest;
    if (fixturePassed) {
      try {
        approvedLatest = recordLocalModuleApprovalEvidence(latest, "fixture-test", result.completedAt, result.attestation, {
          vaultRoot: this.activeVaultRoot(),
          ...(guideScanIndexSnapshot ? { fixtureEvidence: guideScanIndexFixtureEvidence(guideScanIndexSnapshot) } : {}),
        });
      } catch (error) {
        notify.warn(error instanceof Error ? error.message : String(error));
        this.render();
        return null;
      }
    } else {
      approvedLatest = revokeFailedLocalModuleVerification(latest, true);
    }
    const modules = currentModules.map((entry) => entry.id === id
      ? {
        ...approvedLatest,
        lastRun: {
          status: fixtureResult.status,
          ranAt: result.completedAt,
          durationMs: result.durationMs,
          message: fixturePassed
            ? fixtureValidation?.summary ?? `${fixture.label} completed.`
            : fixtureValidation?.summary ?? fixtureResult.errors.join("; "),
          errorCode: fixtureResult.errorCode,
          attestation: result.attestation,
        },
      }
      : entry);
    await this.setModules(modules);
    if (!this.isModalSessionCurrent(session)) return null;
    const validationSummary = fixtureValidation?.summary
      ?? `${fixture.label} did not reach semantic output validation.`;
    if (options.showResult !== false) {
      new ModuleRunResultModal(this.app, normalized, fixtureResult, validationSummary).open();
    }
    this.render();
    return {
      passed: fixturePassed,
      message: fixturePassed
        ? validationSummary
        : fixtureValidation?.summary ?? (fixtureResult.errors.join("; ") || validationSummary),
      errorCode: fixtureResult.errorCode,
    };
  }

  /**
   * Start one probe, fixture test, or guided run for one adapter. The modal scope owns the
   * per-card abort controller, while the runner remains in its default plugin
   * scope through the forwarded signal. This gives close, explicit Cancel,
   * plugin unload, and containment teardown the same process tree.
   */
  private async startModuleRun<T>(
    id: string,
    phase: ModuleManagerRunPhase,
    task: (signal: AbortSignal) => Promise<T>,
  ): Promise<T | null> {
    const modalSession = this.captureModalSession();
    const existing = this.activeModuleRuns.get(id);
    if (existing) {
      const label = existing.phase === "probe" ? "Probe" : existing.phase === "fixture-test" ? "Fixture test" : "Guided run";
      notify.warn(`${label} is already running for adapter ${id}.`);
      return null;
    }
    const run: ActiveModuleManagerRun = {
      phase,
      startedAt: Date.now(),
      controller: new AbortController(),
      cancelling: false,
    };
    const scope = this.moduleRunScope;
    this.activeModuleRuns.set(id, run);
    this.startRunElapsedTicker();
    this.render();
    try {
      return await scope.run((signal) => task(signal), run.controller.signal);
    } catch (error) {
      if (this.isModalSessionCurrent(modalSession)) {
        notify.warn(error instanceof Error ? error.message : String(error));
      }
      return null;
    } finally {
      if (this.activeModuleRuns.get(id) === run) {
        this.activeModuleRuns.delete(id);
        if (this.activeModuleRuns.size === 0) this.stopRunElapsedTicker();
        if (this.isModalSessionCurrent(modalSession)) this.render();
      }
    }
  }

  private cancelModuleRun(id: string): void {
    const run = this.activeModuleRuns.get(id);
    if (!run || run.cancelling) return;
    run.cancelling = true;
    run.controller.abort();
    this.updateModuleRunStatus(id, run);
    // Recreate this card once so the Cancel button reflects the request. The
    // elapsed ticker below only updates its text node and never re-renders.
    this.render();
  }

  private renderModuleRunState(
    parent: HTMLElement,
    config: LocalModuleConfig,
    run: ActiveModuleManagerRun,
  ): void {
    const state = parent.createDiv({
      cls: "molbio-module-run-state",
      attr: {
        role: "status",
        "aria-live": "polite",
        "data-module-run-phase": run.phase,
        "data-module-run-status": run.cancelling ? "cancelling" : "running",
      },
    });
    this.runStatusEls.set(config.id, state);
    this.updateModuleRunStatus(config.id, run);
    const phaseLabel = run.phase === "probe" ? "probe" : run.phase === "fixture-test" ? "fixture test" : "guided run";
    const cancel = this.actionButton(
      parent,
      `Cancel ${phaseLabel} for ${config.label}`,
      "x",
      () => this.cancelModuleRun(config.id),
      "normal",
      run.cancelling ? "Cancelling" : "Cancel",
    );
    cancel.addClass("molbio-module-run-cancel");
    cancel.setAttribute("data-setup-action", `run-cancel-${config.id}`);
    if (run.cancelling) {
      cancel.disabled = true;
      cancel.setAttribute("aria-disabled", "true");
    }
  }

  private setModuleRunActionBusy(button: HTMLButtonElement, run: ActiveModuleManagerRun): void {
    button.disabled = true;
    button.setAttribute("aria-disabled", "true");
    button.setAttribute("aria-busy", "true");
    button.setAttribute("data-module-run-phase", run.phase);
  }

  private startRunElapsedTicker(): void {
    if (this.runElapsedTimer !== null || typeof window === "undefined") return;
    this.runElapsedTimer = window.setInterval(() => {
      if (this.activeModuleRuns.size === 0) {
        this.stopRunElapsedTicker();
        return;
      }
      for (const [id, run] of this.activeModuleRuns) this.updateModuleRunStatus(id, run);
    }, 1000);
  }

  private stopRunElapsedTicker(): void {
    if (this.runElapsedTimer === null || typeof window === "undefined") return;
    window.clearInterval(this.runElapsedTimer);
    this.runElapsedTimer = null;
  }

  private updateModuleRunStatus(id: string, run: ActiveModuleManagerRun): void {
    const status = this.runStatusEls.get(id);
    if (!status) return;
    if (!status.isConnected) {
      this.runStatusEls.delete(id);
      return;
    }
    const elapsedSeconds = Math.max(0, Math.floor((Date.now() - run.startedAt) / 1000));
    const phase = run.phase === "probe" ? "Probing" : run.phase === "fixture-test" ? "Testing" : "Running";
    status.setText(`${run.cancelling ? "Cancelling" : phase} · ${elapsedSeconds}s`);
    status.setAttribute("data-module-run-status", run.cancelling ? "cancelling" : "running");
  }

  /** Marks a button that opens the editor, so a redraw that replaces it can hand focus to its replacement. */
  private opener(button: HTMLButtonElement, key: string): HTMLButtonElement {
    button.setAttribute("data-opener", key);
    return button;
  }

  private openConfigEditor(config: LocalModuleConfig | null): ModuleConfigModal {
    // Saving redraws the list and replaces the button the person came from; when the editor closes, focus goes to its replacement.
    const from = this.contentEl.ownerDocument?.activeElement as HTMLElement | null;
    const key = from && this.contentEl.contains(from) ? from.getAttribute("data-opener") ?? from.getAttribute("data-setup-action") : null;
    let savedId: string | undefined;
    const editor = new ModuleConfigModal(
      this.app,
      this.plugin,
      config,
      (id, previousId) => { savedId = id; this.handleModuleConfigSaved(id, previousId); },
      this.setupOptions,
      () => this.refocusAfterEditor(key, savedId),
    );
    editor.open();
    return editor;
  }

  /** The editor closed: focus the replacement of the button it was opened from, else the control that shows where the person is. */
  private refocusAfterEditor(key: string | null, savedId?: string): void {
    if (!key || this.wasClosed || !this.contentEl.isConnected) return;
    const keyOf = (el: HTMLElement) => el.getAttribute("data-opener") ?? el.getAttribute("data-setup-action");
    const buttons = Array.from(this.contentEl.querySelectorAll<HTMLElement>("[data-opener], [data-setup-action]"));
    // A module saved under a new id has a new card: the same kind of button on it.
    const renamed = savedId ? key.replace(/^(recipe|module|draft)-.*$/, (_match, kind: string) => `${kind}-${savedId}`) : key;
    const target = buttons.find((el) => keyOf(el) === key) ?? buttons.find((el) => keyOf(el) === renamed)
      ?? this.contentEl.querySelector<HTMLElement>('[data-module-filter][aria-pressed="true"]')
      ?? this.contentEl.querySelector<HTMLElement>('.molbio-module-setup-capability[aria-pressed="true"]')
      ?? this.contentEl.querySelector<HTMLElement>('.molbio-module-tab[aria-selected="true"]');
    if (target && !target.matches(":disabled")) { target.focus({ preventScroll: true }); this.keepInView(target); }
  }

  private handleModuleConfigSaved(id?: string, previousId?: string): void {
    if (previousId) this.cancelModuleRun(previousId);
    if (id && id !== previousId) this.cancelModuleRun(id);
    this.invalidateDisplayStatus();
    this.render();
  }

  private async deleteModule(id: string): Promise<void> {
    if (this.armedDeleteId !== id) {
      this.armedDeleteId = id;
      notify.warn(`Press Confirm Delete to remove module ${id}.`);
      this.render();
      return;
    }
    this.cancelModuleRun(id);
    await this.setModules(this.getModules().filter((moduleConfig) => moduleConfig.id !== id));
    this.armedDeleteId = null;
    notify.ok(`Deleted module ${id}.`);
    this.render();
  }

  private async copyModuleJson(moduleConfig: LocalModuleConfig): Promise<void> {
    await copyModuleText(JSON.stringify(moduleConfig, null, 2), "module JSON");
  }

  private async copyAgentPrompt(): Promise<void> {
    if (this.activeTab === "recipes") {
      const selectedRecipe = this.selectedRecipe();
      if (selectedRecipe) {
        await this.copyRecipePrompt(selectedRecipe);
        return;
      }
    }
    const prompt = [
      "Create a trusted Obsidian MolBio local adapter config JSON.",
      `Use schemaVersion 2, kebab-case id, a clear label/description, kind ${LOCAL_MODULE_KINDS.join("|")}, toolClass ${LOCAL_MODULE_TOOL_CLASSES.join("|")}, commandPath as an absolute path, args as an array, inputBinding/outputBinding, input/output formats, environmentAllowlist as names only (never values), timeoutMs, enabled false, and agentEnabled false until reviewed.`,
      "Supported formats: fasta, aligned-fasta, clustal, stockholm, json, tsv, csv, text.",
      "If outputFormat is tsv or csv and the columns are known, set requiredOutputHeaders.",
      "Use {{input}} for file/argument input and {{output}} for file output. Do not use shell strings, arbitrary JavaScript loaders, or direct note mutation.",
      "Call molbio_submit_module_draft with the config object. Do not run the proposed command.",
      "Tell the user to click Review in the MolBio notice. Only the user can approve the module in MolBio Module Manager.",
    ].join("\n");
    await copyModuleText(prompt, "agent module prompt");
  }

  private async copyRecipePrompt(recipe: ModuleRecipe): Promise<void> {
    const commands = recipe.setup ? moduleSetupInstallCommands(recipe.setup, this.setupOptions.platform) : [];
    await copyModuleText(buildModuleAgentPrompt(recipe.config, commands), `${recipe.label} prompt`);
  }

  private selectedRecipe(): ModuleRecipe | null {
    return moduleRecipeCatalog().find((recipe) => recipe.id === this.selectedRecipeId) ?? null;
  }

  private actionButton(
    parent: HTMLElement,
    label: string,
    iconName: string,
    onClick: () => void,
    tone: "normal" | "danger" = "normal",
    visibleLabel = label,
  ): HTMLButtonElement {
    const btn = parent.createEl("button", {
      cls: tone === "danger" ? "molbio-module-action molbio-module-action--danger" : "molbio-module-action",
      attr: { type: "button", "aria-label": label, "aria-description": label, "data-full-text": label },
    });
    const icon = btn.createSpan({ cls: "molbio-module-action-icon" });
    setIcon(icon, iconName);
    btn.createSpan({ text: visibleLabel });
    btn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      onClick();
    });
    return btn;
  }

  private detail(parent: HTMLElement, label: string, value: string): void {
    parent.createEl("dt", { text: label });
    const dd = parent.createEl("dd", { text: value });
    dd.setAttribute("aria-description", value);
    dd.setAttribute("data-full-text", value);
  }
}

function dirnameOf(path: string): string {
  return path.replace(/[\\/][^\\/]*$/, "") || path;
}

/** The one next step after a failed guided test, in plain words. */
function setupTestNextAction(recipe: GuidedModuleRecipe, outcome: { message: string; errorCode?: string }): string {
  if (/found no nucleotide database|is a file, not a database name/.test(outcome.message)) return "Then click Test again.";
  if (outcome.errorCode === "MODULE_CHILD_PROCESS_DENIED" || /containment policy denied/i.test(outcome.message)) {
    return "This program starts other programs, which MolBio's safety sandbox blocks. Choose another tool.";
  }
  if (/does not exist|no longer/i.test(outcome.message)) return "Find the tool again in step 1.";
  if (recipe.setup.workflow === "doi-lookup") return "Check your internet connection, then click Test again.";
  return `Check that step 1 points at ${recipe.setup.toolName}, then click Test again.`;
}

function usesModuleHelper(config: LocalModuleConfig | undefined, path: string, interpreter: string): boolean {
  return !!config && config.args.includes(path) && config.commandPath === interpreter;
}

function parseArgumentList(text: string): { values: string[]; error: null } | { error: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { error: "Invalid JSON — check brackets and quotes." };
  }
  if (!Array.isArray(parsed) || !parsed.every((entry: unknown): entry is string => typeof entry === "string")) {
    return { error: 'Expected a JSON array of strings, e.g. ["arg1", "arg2"].' };
  }
  // Text inputs silently strip line breaks, which would change an imported argument.
  if (parsed.some((entry) => /[\r\n]/.test(entry))) {
    return { error: "Each argument must fit on one line." };
  }
  return { values: parsed, error: null };
}

class ModuleConfigModal extends MolBioModal {
  private readonly plugin: ModuleManagerPlugin;
  private readonly initial: LocalModuleConfig | null;
  private readonly onSaved: (id: string, previousId?: string) => void;

  constructor(
    app: App,
    plugin: ModuleManagerPlugin,
    initial: LocalModuleConfig | null,
    onSaved: (id: string, previousId?: string) => void,
    private readonly setupOptions: ModuleSetupOptions = {},
    private readonly onClosed?: () => void,
  ) {
    super(app, { title: initial ? "Edit MolBio Adapter" : "New MolBio Adapter", size: "md" });
    this.plugin = plugin;
    this.initial = initial;
    this.onSaved = onSaved;
  }

  onClose(): void {
    super.onClose();
    this.onClosed?.();
  }

  private activeVaultRoot(): string | undefined {
    const adapter = this.app.vault.adapter as typeof this.app.vault.adapter & { getBasePath?: () => string };
    return typeof adapter.getBasePath === "function" ? adapter.getBasePath() : undefined;
  }

  onOpen(): void {
    super.onOpen();
    this.contentEl.empty();
    this.contentEl.addClass("molbio-module-config-modal");

    const current = normalizeLocalModuleConfig(this.initial ?? {
      id: "custom-module",
      label: "Custom adapter",
      description: "Local MolBio adapter.",
      kind: "analysis",
      toolClass: "generic",
      enabled: false,
      commandPath: "",
      args: ["{{input}}"],
      inputFormat: "text",
      outputFormat: "text",
      inputBinding: { mode: "file", filename: "input.txt" },
      outputBinding: { mode: "stdout", filename: "output.txt" },
      probeArgs: ["--version"],
      capabilities: [],
      reportKind: "generic",
      timeoutMs: 30_000,
      agentEnabled: false,
    });
    // A new draft may share a default ID, but it does not own a saved record.
    const editingId = this.initial && (this.plugin.settings.moduleConfigs ?? [])
      .some((config) => normalizeLocalModuleConfig(config).id === current.id)
      ? current.id
      : null;
    const openedRecord = JSON.stringify(current);

    const fields = this.contentEl.createDiv({ cls: "molbio-module-form" });
    this.section(fields, "Identity", "Name and classification.");
    const id = this.input(fields, "ID", current.id, "custom-module");
    const label = this.input(fields, "Label", current.label, "Custom module");
    const desc = this.textarea(fields, "Description", current.description, "Describe what this module does.");
    const kind = this.select<LocalModuleKind>(fields, "Kind", Array.from(LOCAL_MODULE_KINDS), current.kind);
    const toolClass = this.select<LocalModuleToolClass>(fields, "Tool class", Array.from(LOCAL_MODULE_TOOL_CLASSES), current.toolClass ?? "generic");

    // The raw execution contract sits behind one disclosure. Guided setup
    // (Set up tab) fills it for the built-in recipes; this is the expert path.
    const advanced = fields.createEl("details", { cls: "molbio-module-advanced" });
    advanced.createEl("summary", { text: "Advanced: command, arguments, and environment" });
    const advancedFields = advanced.createDiv({ cls: "molbio-module-advanced-fields" });
    // A brand-new custom adapter has nothing to run yet: show the fields.
    advanced.open = !this.initial;
    this.section(advancedFields, "Tool Path", "Local binary or wrapper. No shell.");
    const commandPath = this.input(advancedFields, "Command path", current.commandPath, "/usr/local/bin/tool");
    const args = this.argList(advancedFields, "Arguments", current.args, "{{input}}");

    this.section(advancedFields, "Input", "How MolBio passes source data.");
    const inputFormat = this.select<LocalModuleFormat>(advancedFields, "Input format", Array.from(LOCAL_MODULE_FORMATS), current.inputFormat);
    const inputMode = this.select<LocalModuleInputMode>(advancedFields, "Input binding", Array.from(LOCAL_MODULE_INPUT_MODES), current.inputBinding?.mode ?? "file");
    const inputFilename = this.input(advancedFields, "Input filename", current.inputBinding?.filename ?? "input.txt", "input.fasta");

    this.section(advancedFields, "Output", "Where the adapter writes results.");
    const outputFormat = this.select<LocalModuleFormat>(advancedFields, "Output format", Array.from(LOCAL_MODULE_FORMATS), current.outputFormat);
    const outputMode = this.select<LocalModuleOutputMode>(advancedFields, "Output binding", Array.from(LOCAL_MODULE_OUTPUT_MODES), current.outputBinding?.mode ?? "stdout");
    const outputFilename = this.input(advancedFields, "Output filename", current.outputBinding?.filename ?? "output.txt", "output.fasta");
    const outputHeaders = this.input(advancedFields, "Required output headers", (current.requiredOutputHeaders ?? []).join(", "), "name, sequence");

    this.section(advancedFields, "Probe", "Optional health check args.");
    const probeArgs = this.argList(advancedFields, "Probe args", current.probeArgs ?? ["--version"], "--version");

    this.section(advancedFields, "Report", "Notebook record type and capabilities.");
    const reportKind = this.input(advancedFields, "Report kind", current.reportKind ?? current.toolClass ?? current.kind, "motif-scan");
    const capabilities = this.input(advancedFields, "Capabilities", (current.capabilities ?? []).join(", "), "msa, dna, report");

    this.section(advancedFields, "Environment", "Names only. Values are inherited at run time and are never displayed or saved.");
    const environmentAllowlist = this.input(
      advancedFields,
      "Requested variables",
      (current.environmentAllowlist ?? []).join(", "),
      "NCBI_API_KEY, HTTPS_PROXY",
    );

    const timeout = this.input(advancedFields, "Timeout ms", String(current.timeoutMs), "30000");
    this.section(fields, "Approval", "Turn on only after Probe and Test pass. Agents need a separate approval.");
    const enabled = this.checkbox(fields, "Enable after save", current.enabled);
    const agentEnabled = this.checkbox(fields, "Allow agent exposure when enabled", current.agentEnabled);
    const preview = this.contentEl.createEl("details", { cls: "molbio-module-preview molbio-module-preview-details" });
    const previewHead = preview.createEl("summary", { cls: "molbio-module-preview-head" });
    previewHead.createSpan({ cls: "molbio-module-preview-title", text: "Draft" });
    const previewSummary = previewHead.createSpan({ cls: "molbio-module-preview-summary" });
    const previewStatus = preview.createDiv({ cls: "molbio-module-form-status" });
    const previewJson = preview.createEl("pre", { cls: "molbio-module-json-preview" });

    const footer = this.contentEl.createDiv({ cls: "molbio-module-footer" });
    // The alert sits at the left of the docked footer, beside Save and always in view, not at the foot of the
    // scrolling form. It takes the free width and wraps in full; only errors are red (`is-error`).
    const status = footer.createDiv({ cls: "molbio-module-form-status", attr: { role: "alert" } });
    footer.createEl("button", { text: "Cancel" }).addEventListener("click", () => this.close());
    // Route through createActionButton so the Save
    // Module CTA picks up the shared `molbio-action-btn` tokens. The actual
    // handler is wired below once `buildDraft` / validation helpers are
    // defined; the helper's onClick is intentionally a no-op forwarder.
    let saveHandler: (() => Promise<void>) | null = null;
    let saving = false;
    let preserveEnableRefusal = false;
    const save = createActionButton(footer, {
      text: "Save module",
      cta: true,
      onClick: () => {
        if (saveHandler) void saveHandler();
      },
    });
    // Cancel and Save are a band of the dialog frame, outside the scrolling form (about 1,700 px tall).
    this.dockFooterToFrame(footer);

    const buildDraft = (): LocalModuleConfig => normalizeLocalModuleConfig({
      // The form intentionally exposes only the common editable fields. Keep
      // contract metadata added after the first modal version (artifact
      // types, permissions, provenance, health, and execution evidence) intact when
      // an existing adapter is edited.
      ...current,
      id: id.value,
      label: label.value,
      description: desc.value,
      kind: kind.value as LocalModuleKind,
      toolClass: toolClass.value as LocalModuleToolClass,
      enabled: enabled.checked,
      commandPath: commandPath.value,
      args: args.values(),
      inputFormat: inputFormat.value as LocalModuleFormat,
      outputFormat: outputFormat.value as LocalModuleFormat,
      inputBinding: { mode: inputMode.value as LocalModuleInputMode, filename: inputFilename.value },
      outputBinding: { mode: outputMode.value as LocalModuleOutputMode, filename: outputFilename.value },
      requiredOutputHeaders: outputHeaders.value.split(/[;,\n]+/).map((header) => header.trim()).filter(Boolean),
      probeArgs: probeArgs.values(),
      capabilities: capabilities.value.split(/[,\s]+/).filter(Boolean),
      environmentAllowlist: environmentAllowlist.value.split(/[,\s]+/).filter(Boolean),
      reportKind: reportKind.value,
      timeoutMs: Number(timeout.value),
      agentEnabled: agentEnabled.checked,
      createdBy: current.createdBy ?? "user",
      updatedAt: new Date().toISOString(),
    });

    const renderPreview = (sourceEl?: EventTarget | null): void => {
      const draft = buildDraft();
      const validation = validateLocalModuleConfig(draft, { vaultRoot: this.activeVaultRoot() });
      const retainedFormatErrors = !current.agentDraft || outputFormat.value !== current.outputFormat
        ? []
        : current.agentDraft.validationErrors.filter((error) => /^Unsupported (?:input|output) format/.test(error));
      const errors = Array.from(new Set([...validation.errors, ...retainedFormatErrors]));
      previewJson.textContent = JSON.stringify(draft, null, 2);
      // Typing must not invoke file hashing/codesign. This is only a draft
      // hint; Save rechecks the complete approval chain before exposure.
      const exposure = draft.agentEnabled
        ? "agent exposure checked on save"
        : "local only";
      previewSummary.setText(`${draft.toolClass ?? draft.kind} · ${draft.inputBinding?.mode ?? "file"} ${draft.inputFormat} → ${draft.outputBinding?.mode ?? "stdout"} ${draft.outputFormat} · ${draft.enabled ? "on" : "off"} · ${exposure}`);
      previewStatus.empty();
      if (errors.length === 0) {
        previewStatus.createEl("p", { text: validation.warnings.length > 0 ? compactModuleText(validation.warnings.join("; ")) : "Ready." });
      } else {
        previewStatus.createEl("p", { cls: "molbio-seq-error", text: compactModuleText(errors.join("; ")) });
      }
      save.disabled = saving || errors.length > 0;
      const next = errors[0] ?? "";
      // Keep the "turn off Enable after save" guidance visible immediately after
      // toggling the checkbox off when no validation errors remain.
      if (preserveEnableRefusal && errors.length === 0 && !enabled.checked && (!sourceEl || sourceEl === enabled)) {
        return;
      }
      preserveEnableRefusal = false;
      if (status.childElementCount > 0) status.empty();
      if (status.textContent !== next) status.setText(next);
    };

    for (const field of [id, label, desc, kind, toolClass, commandPath, inputFormat, inputMode, inputFilename, outputFormat, outputMode, outputFilename, outputHeaders, reportKind, capabilities, environmentAllowlist, timeout, enabled, agentEnabled]) {
      field.addEventListener("input", (event) => renderPreview(event.currentTarget));
      field.addEventListener("change", (event) => renderPreview(event.currentTarget));
    }
    args.onChange(() => renderPreview());
    probeArgs.onChange(() => renderPreview());

    saveHandler = async () => {
      if (saving) return;
      const session = this.captureModalSession();
      // Clear summaries only when the saved command, args or probe args change.
      let draft = clearChangedProgramHistory(normalizeLocalModuleConfig({
        ...buildDraft(),
        createdBy: current.createdBy ?? "user",
        updatedAt: new Date().toISOString(),
      }), current);
      const validation = validateLocalModuleConfig(draft, { vaultRoot: this.activeVaultRoot() });
      const retainedFormatErrors = !current.agentDraft || outputFormat.value !== current.outputFormat
        ? []
        : current.agentDraft.validationErrors.filter((error) => /^Unsupported (?:input|output) format/.test(error));
      const validationErrors = Array.from(new Set([...validation.errors, ...retainedFormatErrors]));
      preserveEnableRefusal = false;
      status.empty();
      if (validationErrors.length > 0) {
        status.createEl("p", { cls: "is-error", text: validationErrors.join("; ") });
        return;
      }
      const draftRecord = current.agentDraft;
      if (draftRecord) {
        const expectedDigest = draftRecord.status === "approved"
          ? draftRecord.approvedConfigSha256
          : draftRecord.submittedConfigSha256;
        if (expectedDigest !== localModuleConfigSecurityDigest(draft)) {
          const staged = stageImportedLocalModuleConfig(draft, { createdBy: draft.createdBy ?? "agent-mcp" });
          draft = {
            ...staged,
            agentDraft: {
              ...draftRecord,
              status: "pending",
              reviewGeneration: draftRecord.reviewGeneration + 1,
              submittedConfigSha256: localModuleConfigSecurityDigest(staged),
              approvedConfigSha256: undefined,
              validationErrors,
              probeResult: undefined,
              fixtureTestResult: undefined,
              rejectedAt: undefined,
            },
          };
        } else if (draft.agentDraft) {
          draft = { ...draft, agentDraft: { ...draft.agentDraft, reviewGeneration: draftRecord.reviewGeneration + 1 } };
        }
      }
      try {
        if (!draft.enabled) {
          draft = revokeLocalModuleExecutionApproval(draft);
        } else {
          draft = {
            ...recordLocalModuleApprovalEvidence(draft, "local-approve", undefined, undefined, { vaultRoot: this.activeVaultRoot() }),
            enabled: true,
          };
        }
      } catch (error) {
        let setup = !draft.agentDraft && (error as { code?: string } | null)?.code === "MODULE_FIXTURE_TEST_REQUIRED"
          ? moduleRecipeCatalog().find((recipe) => recipe.id === draft.id && !!recipe.setup && !moduleSetupUnsupportedReason(recipe.setup, this.setupOptions.platform))?.setup
          : undefined;
        const helperId = setup?.helperId;
        if (helperId && !usesModuleHelper(
          draft,
          moduleHelperPath(helperId, moduleSetupHelperRoot(this.setupOptions)),
          moduleHelperDefinition(helperId).interpreter,
        )) setup = undefined;
        preserveEnableRefusal = true;
        status.createEl("p", {
          cls: "is-error",
          text: setup
            ? `${setup.toolName} must pass its test again after this change. Clear Enable after save, save, then under Available click Test with ${plainFixture(setup.fixtureLabel).plain} and Turn on ${setup.toolName}.`
            : `${error instanceof Error ? error.message : String(error)} Save execution-contract changes with the module off, then Probe, Test, and Enable it.`,
        });
        status.scrollIntoView({ block: "nearest" });
        return;
      }
      if (draft.enabled && draft.agentEnabled && !isLocalModuleAgentExposed(current, { vaultRoot: this.activeVaultRoot() })) {
        const confirmed = await confirmDialog(this.app, {
          title: "Expose to HTTP/MCP agents?",
          message: `Allow AI agents to run "${draft.label}" through the HTTP bridge or MCP? MolBio will record checksums of its settings, command, interpreter, helper files, PATH, and the allowed environment-variable names. Any change to those revokes agent access until you approve it again. Allowed environment variables: ${(draft.environmentAllowlist ?? []).join(", ") || "none"}. Values are never shown or stored.`,
          confirmText: "Expose to agents",
          cancelText: "Cancel",
          destructive: true,
        });
        if (!this.isModalSessionCurrent(session)) return;
        if (!confirmed) {
          status.createEl("p", { text: "Agent exposure was not enabled. Save canceled so you can review the adapter." });
          return;
        }
        try {
          draft = {
            ...recordLocalModuleApprovalEvidence(draft, "agent-approve", undefined, undefined, { vaultRoot: this.activeVaultRoot() }),
            enabled: true,
            agentEnabled: true,
          };
        } catch (error) {
          status.createEl("p", { cls: "is-error", text: error instanceof Error ? error.message : String(error) });
          return;
        }
      } else if (!draft.agentEnabled) {
        draft = clearLocalModuleAgentApproval(draft);
      }
      const modules = (this.plugin.settings.moduleConfigs ?? []).map((m) => normalizeLocalModuleConfig(m));
      if (draftRecord) {
        // This editor opened on one review of an agent draft. If another
        // window approved, rejected or edited it since, saving this form
        // would write the old review back over the current one.
        const live = modules.find((moduleConfig) => moduleConfig.id === editingId)?.agentDraft;
        if (live?.draftId !== draftRecord.draftId || live.reviewGeneration !== draftRecord.reviewGeneration) {
          status.createEl("p", {
            cls: "is-error",
            text: "This module draft changed in another window. Nothing was saved. Close this editor and reopen the draft to edit its current version.",
          });
          return;
        }
      } else if (editingId && JSON.stringify(modules.find(entry => entry.id === editingId)) !== openedRecord) {
        status.createEl("p", {
          cls: "is-error",
          text: "This module changed or was removed. Reopen the editor to review the current settings.",
        });
        return;
      }
      if (modules.some((moduleConfig) => moduleConfig.id === draft.id && moduleConfig.id !== editingId)) {
        status.createEl("p", {
          cls: "is-error",
          text: `An adapter already uses ID "${draft.id}". Choose another ID.`,
        });
        return;
      }
      const next = modules.filter((m) => m.id !== editingId);
      next.push(draft);
      saving = true;
      save.disabled = true;
      save.setAttribute("aria-busy", "true");
      try {
        await saveModuleDrafts(this.plugin, next);
      } catch (error) {
        saving = false;
        if (!this.isModalSessionCurrent(session)) return;
        save.removeAttribute("aria-busy");
        save.disabled = false;
        preserveEnableRefusal = false;
        status.empty();
        status.createEl("p", {
          cls: "is-error",
          text: `Could not save module: ${error instanceof Error ? error.message : String(error)}`,
        });
        status.scrollIntoView({ block: "nearest" });
        return;
      }
      saving = false;
      this.onSaved(draft.id, editingId ?? undefined);
      notify.ok(`Saved module ${draft.label}.`);
      if (this.isModalSessionCurrent(session)) {
        save.removeAttribute("aria-busy");
        this.close();
      }
    };

    renderPreview();
  }

  private input(parent: HTMLElement, labelText: string, value: string, placeholder: string): HTMLInputElement {
    const label = parent.createEl("label", { cls: "molbio-module-field" });
    label.createSpan({ text: labelText });
    const input = label.createEl("input", { attr: { type: "text", placeholder } });
    input.value = value;
    return input;
  }

  private argList(
    parent: HTMLElement,
    labelText: string,
    initial: string[],
    placeholder: string,
  ): { values: () => string[]; onChange: (cb: () => void) => void } {
    const wrap = parent.createDiv({ cls: "molbio-module-arg-list" });
    wrap.createSpan({ cls: "molbio-module-arg-list-label", text: labelText });
    const rows = wrap.createDiv({ cls: "molbio-module-arg-list-rows" });
    const toolbar = wrap.createDiv({ cls: "molbio-module-arg-list-toolbar" });
    const listeners = new Set<() => void>();
    let values = initial.length > 0 ? [...initial] : [""];
    const emit = () => listeners.forEach((cb) => cb());
    const currentValues = () => Array.from(rows.querySelectorAll<HTMLInputElement>("input"))
      .map((input) => input.value)
      .filter((value) => value.length > 0);
    const render = () => {
      rows.empty();
      for (let i = 0; i < values.length; i++) {
        const row = rows.createDiv({ cls: "molbio-module-arg-row" });
        row.createSpan({ cls: "molbio-module-arg-index", text: String(i + 1) });
        const input = row.createEl("input", {
          attr: {
            type: "text",
            placeholder,
            "aria-label": `${labelText} ${i + 1}`,
          },
        });
        input.value = values[i];
        input.addEventListener("input", () => {
          values = currentValues();
          if (values.length === 0) values = [""];
          emit();
        });
        const remove = row.createEl("button", {
          cls: "molbio-module-arg-remove",
          attr: { type: "button", "aria-label": `Remove ${labelText} ${i + 1}` },
        });
        setIcon(remove, "x");
        remove.addEventListener("click", () => {
          values.splice(i, 1);
          if (values.length === 0) values = [""];
          render();
          emit();
        });
      }
    };
    toolbar.createEl("button", { text: "Add arg", attr: { type: "button" } }).addEventListener("click", () => {
      values = currentValues();
      values.push("");
      render();
      emit();
    });
    const importValues = async () => {
      const session = this.captureModalSession();
      const raw = await promptDialog(this.app, {
        title: `Import ${labelText}`,
        message: `Paste a JSON array of strings for ${labelText}.`,
        placeholder: '["value1", "value2"]',
        initialValue: JSON.stringify(currentValues(), null, 2),
        submitText: "Import",
        multiline: true,
        monospace: true,
        rows: 10,
        validate: (val) => parseArgumentList(val).error,
      });
      if (raw == null || !this.isModalSessionCurrent(session)) return;
      const parsed = parseArgumentList(raw);
      if (parsed.error !== null) throw new Error(parsed.error);
      values = parsed.values.length > 0 ? parsed.values : [""];
      render();
      emit();
    };
    const copyValues = async () => {
      if (!navigator.clipboard?.writeText) {
        notify.copyFailed("no-api");
        return;
      }
      await navigator.clipboard.writeText(JSON.stringify(currentValues(), null, 2));
      notify.copied(`${labelText} JSON`);
    };
    toolbar.createEl("button", { text: "Import", attr: { type: "button" } }).addEventListener("click", () => {
      void importValues().catch((error: unknown) => notify.error("Import JSON", error));
    });
    toolbar.createEl("button", { text: "Copy", attr: { type: "button" } }).addEventListener("click", () => {
      void copyValues().catch(() => notify.copyFailed("manual"));
    });
    render();
    return {
      values: currentValues,
      onChange: (cb: () => void) => { listeners.add(cb); },
    };
  }

  private section(parent: HTMLElement, title: string, description: string): void {
    const section = parent.createDiv({ cls: "molbio-module-form-section" });
    section.createEl("h4", { text: title });
    section.createEl("p", { text: description });
  }

  private textarea(parent: HTMLElement, labelText: string, value: string, placeholder: string): HTMLTextAreaElement {
    const label = parent.createEl("label", { cls: "molbio-module-field" });
    label.createSpan({ text: labelText });
    const input = label.createEl("textarea", { attr: { placeholder } });
    input.value = value;
    input.rows = 3;
    return input;
  }

  private select<T extends string>(parent: HTMLElement, labelText: string, values: T[], value: T): HTMLSelectElement {
    const label = parent.createEl("label", { cls: "molbio-module-field" });
    label.createSpan({ text: labelText });
    const select = label.createEl("select");
    for (const entry of values) select.createEl("option", { value: entry, text: entry });
    select.value = value;
    return select;
  }

  private checkbox(parent: HTMLElement, labelText: string, checked: boolean): HTMLInputElement {
    const label = parent.createEl("label", { cls: "molbio-module-checkbox" });
    const input = label.createEl("input", { attr: { type: "checkbox" } });
    input.checked = checked;
    label.createSpan({ text: labelText });
    return input;
  }
}

class ModuleImportModal extends MolBioModal {
  constructor(
    app: App,
    private readonly plugin: ModuleManagerPlugin,
    private readonly onSaved: (id?: string) => void,
  ) {
    super(app, { title: "Import MolBio module JSON", size: "md" });
  }

  onOpen(): void {
    super.onOpen();
    this.contentEl.empty();
    this.contentEl.addClass("molbio-module-config-modal");
    this.contentEl.createEl("p", {
      cls: "molbio-modal-hint",
      text: "Paste a module JSON object from an agent or another vault. MolBio validates it before saving.",
    });
    const textarea = this.contentEl.createEl("textarea", {
      cls: "molbio-module-import-text",
      attr: { "aria-label": "Module JSON" },
    });
    textarea.rows = 12;
    const preview = this.contentEl.createDiv({ cls: "molbio-module-preview" });
    preview.createEl("h4", { text: "Validated preview" });
    const previewStatus = preview.createDiv({ cls: "molbio-module-form-status" });
    const previewDiff = preview.createDiv({ cls: "molbio-module-diff" });
    const previewJson = preview.createEl("pre", { cls: "molbio-module-json-preview" });
    const status = this.contentEl.createDiv({ cls: "molbio-module-form-status" });
    const footer = this.contentEl.createDiv({ cls: "molbio-module-footer" });
    footer.createEl("button", { text: "Cancel" }).addEventListener("click", () => this.close());
    // Route through createActionButton so the
    // Validate & Save CTA picks up the shared `molbio-action-btn` tokens.
    // The handler below is bound through a forward reference so the
    // existing click logic can stay below `updatePreview` without
    // restructuring the function order.
    let validateSaveHandler: (() => Promise<void>) | null = null;
    const save = createActionButton(footer, {
      text: "Validate and save",
      cta: true,
      onClick: () => {
        if (validateSaveHandler) void validateSaveHandler();
      },
    });
    const updatePreview = (): { validation: ReturnType<typeof validateLocalModuleConfig> | null } => {
      status.empty();
      if (!textarea.value.trim()) {
        previewJson.textContent = "";
        previewStatus.empty();
        previewDiff.empty();
        // The lede already says to paste; this only says what appears here.
        previewStatus.createEl("p", { text: "Checks and the saved config show here." });
        save.disabled = true;
        return { validation: null };
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(textarea.value);
      } catch (err) {
        previewJson.textContent = "";
        previewStatus.empty();
        previewDiff.empty();
        previewStatus.createEl("p", { cls: "molbio-seq-error", text: err instanceof Error ? err.message : String(err) });
        save.disabled = true;
        return { validation: null };
      }
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        previewJson.textContent = "";
        previewStatus.empty();
        previewDiff.empty();
        previewStatus.createEl("p", { cls: "molbio-seq-error", text: "Module JSON must be an object." });
        save.disabled = true;
        return { validation: null };
      }
      const parsedConfig = parsed as Partial<LocalModuleConfig>;
      const existing = (this.plugin.settings.moduleConfigs ?? [])
        .map((m) => normalizeLocalModuleConfig(m))
        .find((m) => m.id === normalizeLocalModuleConfig(parsedConfig).id);
      // Older exported JSON may not know about newer contract metadata. Merge
      // it over the existing record before normalization so a replacement
      // import cannot erase fields that the import form does not mention.
      const stagedInput = existing ? { ...existing, ...parsedConfig } : parsedConfig;
      const staged = stageImportedLocalModuleConfig(stagedInput, {
        createdBy: existing?.createdBy ?? "agent-import",
      });
      const validation = validateLocalModuleConfig(stagedInput, { vaultRoot: getLocalModuleVaultRoot(this.app.vault.adapter) });
      const previewConfig = validation.normalized ?? staged;
      previewJson.textContent = JSON.stringify(previewConfig, null, 2);
      previewDiff.empty();
      const diffs = existing ? moduleConfigDiff(existing, previewConfig) : ["New adapter config will be added."];
      previewDiff.createEl("h5", { text: existing ? "Changes" : "New adapter" });
      const diffList = previewDiff.createEl("ul");
      for (const diff of diffs) diffList.createEl("li", { text: diff });
      previewStatus.empty();
      if (validation.ok) {
        const warningText = validation.warnings.length > 0 ? ` ${validation.warnings.join("; ")}` : "";
        previewStatus.createEl("p", {
          text: `Staged as a disabled draft. Probe and test it, then enable it explicitly.${warningText}`,
        });
      } else {
        previewStatus.createEl("p", { cls: "molbio-seq-error", text: validation.errors.join("; ") });
      }
      save.disabled = !validation.ok;
      return { validation };
    };

    textarea.addEventListener("input", () => {
      updatePreview();
    });

    validateSaveHandler = async () => {
      if (save.disabled) return;
      status.empty();
      const parsed = updatePreview().validation;
      if (!parsed) return;
      const validation = parsed;
      if (!validation.ok || !validation.normalized) {
        status.createEl("p", { cls: "molbio-seq-error", text: validation.errors.join("; ") });
        return;
      }
      const session = this.captureModalSession();
      const staged = stageImportedLocalModuleConfig(validation.normalized);
      const reviewed = JSON.stringify((this.plugin.settings.moduleConfigs ?? [])
        .map(m => normalizeLocalModuleConfig(m)).find(m => m.id === staged.id));
      const confirmed = await confirmDialog(this.app, {
        title: "Import disabled adapter draft?",
        message: `Import saves "${validation.normalized.label}" as a disabled draft without running it. Probe and Test Adapter can run the command while disabled. Test Adapter may send sample data and a configured token to the endpoint. Routine runs require enablement. Agent access requires separate approval.`,
        confirmText: "Import disabled draft",
        cancelText: "Cancel",
        destructive: true,
      });
      if (!this.isModalSessionCurrent(session)) return;
      if (!confirmed) {
        status.createEl("p", { text: "Import canceled. No module settings were changed." });
        return;
      }
      const modules = (this.plugin.settings.moduleConfigs ?? []).map((m) => normalizeLocalModuleConfig(m));
      if (JSON.stringify(modules.find(m => m.id === staged.id)) !== reviewed) {
        updatePreview();
        status.createEl("p", { cls: "is-error", text: "The module changed. Review the current settings before importing." });
        return;
      }
      save.disabled = true;
      textarea.readOnly = true;
      try {
        await saveModuleDrafts(this.plugin, [...modules.filter(m => m.id !== staged.id), staged]);
      } catch (error) {
        if (this.isModalSessionCurrent(session)) {
          textarea.readOnly = false;
          save.disabled = false;
        }
        notify.error("Import module", error);
        return;
      }
      this.onSaved(staged.id);
      notify.ok(`Staged ${staged.label} as a disabled draft. Probe/test it before enabling.`);
      if (this.isModalSessionCurrent(session)) this.close();
    };

    updatePreview();
  }
}

class ModuleAgentPromptModal extends MolBioModal {
  constructor(app: App) {
    super(app, { title: "Ask agent to add tool", size: "sm" });
  }

  onOpen(): void {
    super.onOpen();
    this.contentEl.empty();
    this.contentEl.addClass("molbio-module-config-modal");
    this.contentEl.createEl("p", {
      cls: "molbio-modal-hint",
      text: "Describe any CLI-compatible tool. MolBio copies steps for the agent to submit a disabled draft for human review.",
    });
    const fields = this.contentEl.createDiv({ cls: "molbio-module-form" });
    const toolName = this.input(fields, "Tool name", "", "FAMSA, FIMO, my-research-qc");
    const intent = this.textarea(fields, "Intent", "", "Run an MSA, scan motifs, generate a QC report, export a custom table.");
    const output = this.contentEl.createEl("pre", { cls: "molbio-module-json-preview molbio-module-agent-prompt" });
    const footer = this.contentEl.createDiv({ cls: "molbio-module-footer" });
    footer.createEl("button", { text: "Close" }).addEventListener("click", () => this.close());
    const render = (): string => {
      const prompt = buildGenericAgentPrompt(toolName.value || "preferred local tool", intent.value || "create a safe MolBio adapter");
      output.textContent = prompt;
      return prompt;
    };
    createActionButton(footer, {
      text: "Copy agent prompt",
      cta: true,
      onClick: () => { void copyModuleText(render(), "agent adapter prompt"); },
    });
    for (const field of [toolName, intent]) {
      field.addEventListener("input", render);
      field.addEventListener("change", render);
    }
    render();
  }

  private input(parent: HTMLElement, labelText: string, value: string, placeholder: string): HTMLInputElement {
    const label = parent.createEl("label", { cls: "molbio-module-field" });
    label.createSpan({ text: labelText });
    const input = label.createEl("input", { attr: { type: "text", placeholder } });
    input.value = value;
    return input;
  }

  private textarea(parent: HTMLElement, labelText: string, value: string, placeholder: string): HTMLTextAreaElement {
    const label = parent.createEl("label", { cls: "molbio-module-field" });
    label.createSpan({ text: labelText });
    const input = label.createEl("textarea", { attr: { placeholder } });
    input.value = value;
    input.rows = 4;
    return input;
  }
}

class ModuleRunResultModal extends MolBioModal {
  constructor(
    app: App,
    private readonly moduleConfig: LocalModuleConfig,
    private readonly result: Awaited<ReturnType<typeof runLocalModuleCommand>>,
    private readonly fixtureValidationSummary: string,
  ) {
    super(app, { title: `Adapter Test: ${moduleConfig.label}`, size: "md" });
  }

  onOpen(): void {
    super.onOpen();
    this.contentEl.empty();
    this.contentEl.addClass("molbio-module-config-modal");
    const summary = this.contentEl.createDiv({ cls: "molbio-module-preview" });
    summary.createEl("h4", { text: this.result.ok ? "Fixture test succeeded" : "Fixture test failed" });
    summary.createEl("p", {
      text: `${this.moduleConfig.inputBinding?.mode ?? "file"} ${this.moduleConfig.inputFormat} → ${this.moduleConfig.outputBinding?.mode ?? "stdout"} ${this.moduleConfig.outputFormat} · ${this.result.durationMs} ms`,
    });
    summary.createEl("p", { text: `Validation: ${this.fixtureValidationSummary}` });
    if (this.result.warnings.length > 0) {
      summary.createEl("p", { text: `Warnings: ${this.result.warnings.join("; ")}` });
    }
    if (this.result.errors.length > 0) {
      summary.createEl("p", { cls: "molbio-seq-error", text: this.result.errors.join("; ") });
    }
    this.contentEl.createEl("h4", { text: "Output preview" });
    this.contentEl.createEl("pre", {
      cls: "molbio-module-json-preview",
      text: truncatePreview(this.result.outputText || this.result.stdout || this.result.stderr || "(no output)"),
    });
    const footer = this.contentEl.createDiv({ cls: "molbio-module-footer" });
    // Close, then the primary action at the end, as in the other module dialogs.
    footer.createEl("button", { text: "Close" }).addEventListener("click", () => this.close());
    const session = this.captureModalSession();
    const save = createActionButton(footer, {
      text: "Save report",
      cta: true,
      onClick: () => {
        if (save.disabled || !this.isModalSessionCurrent(session)) return;
        save.disabled = true;
        save.setAttribute("aria-busy", "true");
        void this.saveReport(session)
          .catch((error) => notify.error("Save module report", error))
          .finally(() => {
            save.disabled = false;
            save.removeAttribute("aria-busy");
          });
      },
    });
  }

  private async saveReport(session: number): Promise<void> {
    const rawOutput = this.result.outputText || this.result.stdout || this.result.stderr || "(no output)";
    let completeOutput: string;
    try {
      completeOutput = completeModuleReportOutput(rawOutput);
    } catch (error) {
      notify.warn(error instanceof Error ? error.message : String(error));
      return;
    }
    const now = new Date();
    const stamp = localDateTimeStamp(now);
    const folder = configuredReportFolder(this.app);
    try {
      await ensureGeneratedOutputFolder(this.app, folder, () => this.isModalSessionCurrent(session));
    } catch (error) {
      // Another save can create the report folder first.
      const existing = this.app.vault.getAbstractFileByPath(folder);
      if (!existing || !("children" in existing)) throw error;
    }
    if (!this.isModalSessionCurrent(session)) return;
    const naming = generatedOutputName(this.app, `Module ${this.moduleConfig.id} ${stamp}`, {
      folder,
      fallback: `module-${this.moduleConfig.id}-report`,
    });
    const note = buildOperationReportNote({
      operationName: "local-module",
      status: this.result.ok ? "succeeded" : "failed",
      title: `${this.moduleConfig.label} module report - ${now.toLocaleString()}`,
      summary: `${this.moduleConfig.label} fixture test ${this.result.ok ? "completed" : "failed"}.`,
      source: MOLBIO_REPORT_SOURCES.moduleManager,
      by: "user",
      createdAt: now.toISOString(),
      inputs: [
        { label: "Adapter", value: this.moduleConfig.id },
        { label: "Tool class", value: this.moduleConfig.toolClass ?? this.moduleConfig.kind },
        { label: "Input", value: `${this.moduleConfig.inputBinding?.mode ?? "file"} ${this.moduleConfig.inputFormat}` },
        { label: "Output", value: `${this.moduleConfig.outputBinding?.mode ?? "stdout"} ${this.moduleConfig.outputFormat}` },
      ],
      outputs: [
        { label: "Status", value: this.result.status },
        { label: "Duration", value: this.result.durationMs, unit: "ms" },
        { label: "Output characters", value: completeOutput.length },
        { label: "Fixture validation", value: this.fixtureValidationSummary },
      ],
      warnings: this.result.warnings,
      errors: this.result.errors,
      review: {
        outputLength: completeOutput.length,
        provenance: `module:${this.moduleConfig.id}`,
        nextActions: ["Review the adapter output, enable the adapter only after validating the local binary, or run it from the relevant workflow."],
      },
      frontmatter: {
        "molbio-module-id": this.moduleConfig.id,
        "molbio-module-tool-class": this.moduleConfig.toolClass ?? this.moduleConfig.kind,
        "molbio-module-report-kind": this.moduleConfig.reportKind ?? this.moduleConfig.toolClass ?? this.moduleConfig.kind,
        "molbio-output-display-name": naming.displayName,
        "molbio-output-full-name": naming.provenanceName,
        "molbio-output-file-stem": naming.fileStem,
      },
      sections: [
        {
          title: "Adapter contract",
          body: [
            "```json",
            JSON.stringify({
              id: this.moduleConfig.id,
              label: this.moduleConfig.label,
              toolClass: this.moduleConfig.toolClass,
              commandPath: this.moduleConfig.commandPath,
              args: this.moduleConfig.args,
              inputBinding: this.moduleConfig.inputBinding,
              outputBinding: this.moduleConfig.outputBinding,
              inputFormat: this.moduleConfig.inputFormat,
              outputFormat: this.moduleConfig.outputFormat,
              reportKind: this.moduleConfig.reportKind,
            }, null, 2),
            "```",
          ].join("\n"),
        },
        {
          title: "Fixture evidence",
          body: [
            "```json",
            JSON.stringify(moduleFixtureReportEvidence(this.result.attestation, this.fixtureValidationSummary), null, 2),
            "```",
          ].join("\n"),
        },
        {
          title: "Module output",
          body: fenceModuleOutput(completeOutput),
        },
      ],
    });
    await this.app.vault.create(naming.filePath, note);
    // If findUnusedVaultPath bumped the file to `-2`/`-3`/… because a
    // prior module run already landed at `${fileStem}.md`, surface that as
    // "(renamed from <fileStem>.md)" so users see the suffix was chosen for
    // them. When stems match (no collision) the toast is unchanged.
    const landedStem = naming.filePath.replace(/\.md$/, "").split("/").pop() ?? naming.fileStem;
    const requestedName = landedStem === naming.fileStem ? undefined : `${naming.fileStem}.md`;
    notify.createdNote(naming.displayName, naming.filePath, requestedName);
    if (this.isModalSessionCurrent(session)) this.close();
  }
}

function moduleFixtureReportEvidence(
  attestation: Awaited<ReturnType<typeof runLocalModuleCommand>>["attestation"],
  validationSummary: string,
): Record<string, unknown> {
  return {
    validationSummary: validationSummary.slice(0, 1_000),
    attestation: localModuleReportAttestation(attestation),
  };
}

function moduleConfigDiff(before: LocalModuleConfig, after: LocalModuleConfig): string[] {
  const fields: Array<keyof LocalModuleConfig> = [
    "label",
    "description",
    "kind",
    "toolClass",
    "commandPath",
    "args",
    "inputFormat",
    "outputFormat",
    "requiredOutputHeaders",
    "inputBinding",
    "outputBinding",
    "probeArgs",
    "capabilities",
    "reportKind",
    "timeoutMs",
    "enabled",
    "agentEnabled",
  ];
  const diffs: string[] = [];
  for (const field of fields) {
    const oldValue = JSON.stringify(before[field]);
    const newValue = JSON.stringify(after[field]);
    if (oldValue !== newValue) diffs.push(`${String(field)}: ${oldValue ?? "unset"} → ${newValue ?? "unset"}`);
  }
  return diffs.length > 0 ? diffs : ["No changes from the existing adapter."];
}

function buildGenericAgentPrompt(toolName: string, intent: string): string {
  const draft: LocalModuleConfig = {
    schemaVersion: 2,
    id: "replace-with-kebab-case-id",
    label: toolName,
    description: intent,
    kind: "analysis",
    toolClass: "generic",
    enabled: false,
    commandPath: "/absolute/path/to/tool",
    args: ["{{input}}"],
    inputFormat: "fasta",
    outputFormat: "text",
    inputBinding: { mode: "file", filename: "input.fasta" },
    outputBinding: { mode: "stdout", filename: "output.txt" },
    probeArgs: ["--version"],
    capabilities: ["replace-with-capability"],
    reportKind: "generic",
    timeoutMs: 30000,
    agentEnabled: false,
  };
  return buildModuleAgentPrompt(draft);
}

function truncatePreview(value: string): string {
  return value.length > 6000 ? `${value.slice(0, 6000)}\n\n[truncated]` : value;
}
