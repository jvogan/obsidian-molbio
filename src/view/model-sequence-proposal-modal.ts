import { App, Setting, TFile, setIcon, type EventRef } from "obsidian";
import { parseModelSequenceProposal, type NormalizedModelSequenceProposal } from "../plasmid/model-sequence-proposal";
import {
  motifConstraintDisplayName,
  type MotifConstraint,
  type MotifConstraintKind,
  type MotifConstraintMode,
  type MotifConstraintScope,
  type MotifConstraintSeverity,
  type MotifConstraintStrand,
} from "../plasmid/motif-constraints";
import {
  applyModelSequenceProposal,
  previewModelSequenceProposal,
  type ModelSequenceProposalPreviewEntry,
  type ModelSequenceProposalPreviewResult,
} from "../plasmid/model-sequence-review";
import {
  buildModelSequenceCodingContext,
  type ModelSequenceCodingContext,
  type ModelSequenceRange,
} from "../plasmid/model-sequence-context";
import {
  buildModelSequenceModuleRunRequest,
  buildModelSequenceProposalDraft,
  validateModelSequenceModuleProposalScope,
  type ModelSequenceProposalDraftResult,
  type ModelSequenceProposalModelId,
  type ModelSequenceRequestSelection,
} from "../plasmid/model-sequence-request";
import {
  MODEL_SEQUENCE_PROPOSAL_MODELS,
  MODEL_SEQUENCE_RECOMMENDED_MODULE_IDS,
  modelSequenceModelMetadata,
} from "../plasmid/model-sequence-generators";
import { parsePlasmidBlock } from "../plasmid/parse";
import { extractPlasmidBlockBody } from "../plasmid/feature-yaml";
import { previewSequenceEdit } from "../plasmid/sequence-edit";
import { dropPinsForRewrite, followPinsThroughEdits } from "./translation-pin-sync";
import {
  applyPlasmidTransformToSource,
  applySequenceEditToSource,
  featureChangesForPlasmidTransform,
} from "../plasmid/sequence-edit-source";
import type { Plasmid } from "../plasmid/types";
import { plasmidFeatureCount } from "../plasmid/display-features";
import {
  getLocalModuleVaultRoot,
  isLocalModuleLocallyApproved,
  normalizeLocalModuleConfig,
  runLocalModuleCommand,
  type LocalModuleConfig,
} from "../modules/local-modules";
import { builtinModuleRecipeConfigs } from "../modules/module-recipes";
import { getMolBioPlugin } from "../plugin-id";
import { notify } from "../util/notify";
import { MolBioModal } from "./molbio-modal";
import { resolveActivePlasmidFile, resolveActiveWorkbenchSelectionContext } from "./active-plasmid-file";
import { addTooltipOnOverflow, clearObsidianTooltips, setButtonDisabledReason } from "./ui-utils";
import type { WorkbenchAgentSelectionContext } from "./molecular-workbench-view";
import { openEditorsDiffer } from "../util/open-note-editor";
import { atomicProcessVaultText } from "../util/source-frontmatter";
import { logActivity } from "./activity-log";
import { createModelAdapterAbortError } from "./model-adapter-preview-transport";
import { computeVaultRevision, type VaultRevision } from "../vault-revision";
import {
  bindModelSequenceModuleEvidence,
  classifyModelSequenceDecisionSourcePrivacy,
  matchingModelSequenceModuleEvidence,
  persistModelSequenceDecision,
  type ModelSequenceDecisionSourcePrivacy,
  type ModelSequenceModuleRunEvidence,
} from "./model-sequence-decision-report";

export interface ModelSequenceProposalModalOptions {
  app: App;
  file?: TFile | null;
  plasmid?: Plasmid | null;
  proposalJson?: unknown;
  onApplied?: () => void;
}

interface ParsedProposalState {
  inputText: string;
  jsonMotifConstraints: MotifConstraint[];
  raw: unknown;
  proposal: NormalizedModelSequenceProposal;
  preview: ModelSequenceProposalPreviewResult;
  sourceBlock: string | null;
  moduleEvidence?: ModelSequenceModuleRunEvidence;
}

interface ModelCandidateProvenance {
  kind?: "raw-model" | "deterministically-repaired";
  recommended: boolean;
  repairPatchCount: number;
  aminoAcidChanges?: unknown[];
  necessaryNucleotideChanges?: unknown[];
  optionalCodonOptimizationChanges?: unknown[];
}

interface ModelSequenceProposalPlugin {
  settings?: {
    moduleConfigs?: LocalModuleConfig[];
  };
}

type ModelAdapterReadinessStatus =
  | "recipe"
  | "disabled"
  | "local-unapproved"
  | "contract-mismatch"
  | "ready";

interface ModelAdapterReadiness {
  id: string;
  label: string;
  commandPath: string;
  configured: boolean;
  enabled: boolean;
  contractOk: boolean;
  status: ModelAdapterReadinessStatus;
  statusLabel: string;
  detail: string;
  capabilities: string[];
}

const MODEL_SEQUENCE_DRAFT_IDS = new Set<ModelSequenceProposalModelId>([
  "deterministic-sequence-generator",
  ...MODEL_SEQUENCE_RECOMMENDED_MODULE_IDS,
]);
const UPDATING_PROPOSAL_PREVIEW = "Updating proposal preview…";
const RESELECT_PROPOSAL_RANGE = "Select the range again in the Workbench, then reopen Model review.";
/** Pixels needed under the Draft row for a pasted proposal's first candidate to show its first lines. */
const FIRST_CANDIDATE_ROOM = 96;
let modelReadinessHeadingId = 0;

/** The protein request authorizes complete codons; infill remains selection-exact. */
export function modelAdapterAuthorizedEditRange(task: unknown, context: ModelSequenceCodingContext | null): ModelSequenceRange | undefined {
  return task === "modify-protein-coding-window" && context
    ? { start: context.codonWindow.genomicStart, end: context.codonWindow.genomicEnd }
    : undefined;
}

export class ModelSequenceProposalModal extends MolBioModal {
  private file: TFile | null;
  private plasmid: Plasmid | null;
  private readonly resolvesActiveFileOnOpen: boolean;
  private readonly reloadsPlasmidOnOpen: boolean;
  private readonly onApplied?: () => void;
  private proposalText = "";
  private parsed: ParsedProposalState | null = null;
  // Not "selection": Obsidian's Modal keeps its own focus-restore `selection`
  // and calls selection.win.focus() on close.
  private proposalSelection: WorkbenchAgentSelectionContext | null = null;
  private proposalSelectionNeedsReview = false;
  private selectedIndex = 0;
  private reviewSourceBlock: string | null = null;
  private heroNameEl: HTMLElement | null = null;
  private heroSummaryEl: HTMLElement | null = null;
  private targetFactsEl: HTMLElement | null = null;
  private previewEl: HTMLElement | null = null;
  private statusEl: HTMLElement | null = null;
  private textareaEl: HTMLTextAreaElement | null = null;
  private applyBtn: HTMLButtonElement | null = null;
  private codingContextHostEl: HTMLElement | null = null;
  private advancedEl: HTMLDetailsElement | null = null;
  private applyingModelProposal = false;
  private motifKind: MotifConstraintKind = "protein-prosite";
  private motifMode: MotifConstraintMode = "require";
  private motifScope: MotifConstraintScope = "protein-window";
  private motifStrand: MotifConstraintStrand = "top";
  private motifSeverity: MotifConstraintSeverity = "error";
  private motifPattern = "";
  private motifPatternEl: HTMLInputElement | null = null;
  private previewRefreshTimer: number | null = null;
  private runningModelAdapter = false;
  private modelAdapterAbortController: AbortController | null = null;
  private modelAdapterRunGeneration = 0;
  private modelAdapterTargetWatchTimer: number | null = null;
  private modelModuleEvidence: ModelSequenceModuleRunEvidence | null = null;
  private readonly modelTargetEventRefs: EventRef[] = [];
  private readonly modelRunButtons = new Set<HTMLButtonElement>();

  constructor(opts: ModelSequenceProposalModalOptions) {
    super(opts.app, {
      title: "Review model proposal",
      description: "Preview reviewed model sequence edits before applying one candidate.",
    });
    this.file = opts.file ?? null;
    this.plasmid = opts.plasmid ?? null;
    this.resolvesActiveFileOnOpen = !opts.file;
    this.reloadsPlasmidOnOpen = !opts.plasmid;
    this.onApplied = opts.onApplied;
    if (opts.proposalJson !== undefined) {
      this.proposalText = JSON.stringify(opts.proposalJson, null, 2);
    }
  }

  async onOpen(): Promise<void> {
    clearObsidianTooltips();
    super.onOpen();
    const session = this.captureModalSession();
    if (this.resolvesActiveFileOnOpen) {
      // A command-palette instance follows the active note on every reuse;
      // retaining the file resolved during its first open would review a stale
      // construct after the user navigates and reopens the controller.
      this.file = null;
    }
    if (this.reloadsPlasmidOnOpen) this.plasmid = null;
    this.modelRunButtons.clear();
    this.modelModuleEvidence = null;
    this.contentEl.empty();
    this.contentEl.addClass("molbio-model-proposal-modal");

    await this.resolveContext(session);
    if (!this.isModalSessionCurrent(session)) return;
    if (!this.file || !this.plasmid) {
      notify.warn("Open a plasmid note before reviewing model proposals.");
      this.close();
      return;
    }
    this.registerModelTargetInvalidationHooks();

    const hero = this.contentEl.createDiv({ cls: "molbio-model-proposal-hero" });
    const icon = hero.createSpan({ cls: "molbio-model-proposal-hero-icon" });
    setIcon(icon, "brain-circuit");
    const text = hero.createDiv({ cls: "molbio-model-proposal-hero-text" });
    this.heroNameEl = text.createEl("h3", { text: this.plasmid.name });
    this.heroSummaryEl = text.createSpan();

    this.targetFactsEl = this.contentEl.createDiv({ cls: "molbio-model-proposal-target" });
    this.renderMotifControls(this.contentEl);

    this.statusEl = this.contentEl.createDiv({
      cls: "molbio-model-proposal-status",
      attr: { "aria-live": "polite" },
    });

    this.advancedEl = this.contentEl.createEl("details", {
      cls: "molbio-model-proposal-advanced",
      attr: { open: "" },
    });
    const advancedSummary = this.advancedEl.createEl("summary", {
      cls: "molbio-model-proposal-advanced-summary",
    });
    advancedSummary.createSpan({ text: "Adapter setup and proposal JSON" });
    advancedSummary.createEl("small", { text: "Diagnostics stay available without crowding reviewed candidates." });
    const advancedBody = this.advancedEl.createDiv({ cls: "molbio-model-proposal-advanced-body" });

    this.renderLocalModuleRunActions(advancedBody);

    const inputWrap = advancedBody.createDiv({ cls: "molbio-model-proposal-input" });
    inputWrap.createEl("label", {
      cls: "molbio-model-proposal-label",
      text: "Proposal JSON",
      attr: { for: "molbio-model-proposal-json" },
    });
    this.textareaEl = inputWrap.createEl("textarea", {
      cls: "molbio-import-textarea molbio-model-proposal-textarea",
      attr: {
        id: "molbio-model-proposal-json",
        rows: "9",
        spellcheck: "false",
        autocorrect: "off",
        autocapitalize: "off",
        placeholder: '{\n  "kind": "model-sequence-proposal",\n  "model": "evo2-sequence-model",\n  "proposals": []\n}',
      },
    });
    this.textareaEl.value = this.proposalText;
    this.textareaEl.addEventListener("input", () => {
      this.proposalText = this.textareaEl?.value ?? "";
      this.scheduleParseAndPreview();
    });

    const inputActions = inputWrap.createDiv({ cls: "molbio-model-proposal-input-actions" });
    const pasteBtn = inputActions.createEl("button", {
      text: "Paste",
      attr: { type: "button" },
    });
    pasteBtn.addEventListener("click", () => {
      void this.pasteFromClipboard();
    });
    const previewBtn = inputActions.createEl("button", {
      cls: "molbio-model-proposal-secondary-action",
      text: "Preview",
      attr: {
        type: "button",
      },
    });
    previewBtn.addEventListener("click", () => this.parseAndPreview());

    const draftActions = inputWrap.createDiv({ cls: "molbio-model-proposal-draft-actions" });
    draftActions.createSpan({ cls: "molbio-model-proposal-draft-label", text: "Draft" });
    for (const model of MODEL_SEQUENCE_PROPOSAL_MODELS) {
      if (!MODEL_SEQUENCE_DRAFT_IDS.has(model.id)) continue;
      this.createDraftButton(draftActions, model.shortLabel, model.icon, model.id);
    }

    this.previewEl = this.contentEl.createDiv({ cls: "molbio-model-proposal-preview" });
    // After the candidates, so Proposal JSON and the first candidate are high in the review. styles.css hides
    // the table while the section above is collapsed.
    this.renderAdapterReadiness(this.contentEl);

    new Setting(this.contentEl)
      .addButton((btn) => {
        const cancelBtn = btn
          .setButtonText("Cancel")
          .onClick(() => this.close()).buttonEl;
        cancelBtn.dataset.modelProposalAction = "cancel";
        cancelBtn.setAttribute("aria-label", "Cancel model proposal review");
      })
      .addButton((btn) => {
        this.applyBtn = btn
          .setButtonText("Apply selected")
          .setCta()
          .onClick(() => {
            void this.applySelected();
          }).buttonEl;
        this.applyBtn.dataset.modelProposalAction = "apply";
      });

    this.scope.register(["Mod"], "Enter", () => {
      void this.applySelected();
      return false;
    });

    this.parseAndPreview();
    this.focusProposalJson();
    clearObsidianTooltips();
  }

  /**
   * The review opens with Proposal JSON focused, so typing or pasting right away writes into it. Candidates appear
   * under the field's Draft row: where the window has room there for the first one to start, the review opens at
   * its top. A shorter window opens at the field's own block, so the field and a pasted proposal's first candidate
   * are above the dialog's buttons.
   */
  private focusProposalJson(): void {
    const field = this.textareaEl;
    if (!field) return;
    field.focus({ preventScroll: true });
    const content = this.contentEl;
    const origin = content.getBoundingClientRect().top - content.scrollTop;
    const footer = content.querySelector<HTMLElement>(":scope > .setting-item");
    const end = content.querySelector<HTMLElement>(".molbio-model-proposal-draft-actions") ?? field;
    const room = content.clientHeight - (footer?.offsetHeight ?? 0) - (end.getBoundingClientRect().bottom - origin);
    if (room >= FIRST_CANDIDATE_ROOM) return;
    const block = field.closest<HTMLElement>(".molbio-model-proposal-input") ?? field;
    content.scrollTop = Math.ceil(block.getBoundingClientRect().top - origin - 4);
  }

  onClose(): void {
    this.abortModelAdapterRun("Model adapter preview cancelled because the review closed.");
    for (const ref of this.modelTargetEventRefs.splice(0)) this.app.vault.offref(ref);
    this.clearScheduledPreview();
    this.modelRunButtons.clear();
    this.modelModuleEvidence = null;
    this.reviewSourceBlock = null;
    this.heroNameEl = null;
    this.heroSummaryEl = null;
    this.targetFactsEl = null;
    this.previewEl = null;
    this.statusEl = null;
    this.textareaEl = null;
    this.applyBtn = null;
    this.codingContextHostEl = null;
    this.advancedEl = null;
    this.motifPatternEl = null;
    clearObsidianTooltips();
    this.contentEl.empty();
    super.onClose();
    clearObsidianTooltips();
  }

  private async resolveContext(session: number): Promise<void> {
    this.proposalSelection = resolveActiveWorkbenchSelectionContext(this.app);
    this.proposalSelectionNeedsReview = false;
    if (!this.file) {
      this.file = resolveActivePlasmidFile(this.app);
    }
    this.reviewSourceBlock = null;
    if (!this.file) return;
    if (this.proposalSelection?.filePath !== this.file.path) this.proposalSelection = null;
    const targetFile = this.file;
    try {
      const source = await this.app.vault.cachedRead(targetFile);
      if (!this.isModalSessionCurrent(session) || this.file !== targetFile) return;
      const block = extractPlasmidBlockBody(source);
      const parsed = parsePlasmidBlock(block);
      if (!parsed.ok) return;
      this.refreshReviewSelection(parsed.plasmid);
      this.plasmid = parsed.plasmid;
      this.reviewSourceBlock = block;
    } catch {
      // A supplied plasmid can still be previewed. Apply requires reviewed source text.
    }
  }

  private refreshReviewSelection(plasmid: Plasmid): void {
    const selection = this.proposalSelection;
    if (!selection) return;
    const { feature, range } = selection;
    const sameSequence = !this.plasmid || (plasmid.sequence === this.plasmid.sequence
      && plasmid.length === this.plasmid.length && plasmid.topology === this.plasmid.topology);
    if (sameSequence && !feature) return;
    if (sameSequence && feature) {
      const { id } = feature;
      // Legacy annotations can be selected when opening on the current map.
      // After a source change, only a stable ID can identify a feature.
      const matches = id ? plasmid.features.filter((candidate) => candidate.id === id) : [];
      const live = matches.length === 1 ? matches[0] : undefined;
      if (live && live.start === range.startBp && live.end === range.endBp && live.strand === feature.strand) {
        this.proposalSelection = {
          ...selection,
          feature: { ...feature, name: live.name, type: live.type },
          range: { ...range, label: live.name },
        };
        return;
      }
      if (!id && this.reviewSourceBlock === null && feature.yamlIndex !== null) {
        const original = plasmid.features[feature.yamlIndex];
        if (original && original.name === feature.name && original.type === feature.type
          && original.start === range.startBp && original.end === range.endBp && original.strand === feature.strand) return;
      }
    }
    this.proposalSelection = null;
    this.proposalSelectionNeedsReview = true;
  }

  private renderTargetFacts(): void {
    const target = this.targetFactsEl;
    if (!target || !this.file || !this.plasmid) return;
    target.empty();
    this.renderTargetFact(target, "Note", this.file.path);
    this.renderTargetFact(target, "Plasmid", this.plasmid.name);
    if (this.proposalSelection) {
      const range = this.proposalSelection.range;
      const label = this.proposalSelection.feature?.name ?? range.label ?? range.kind;
      this.renderTargetFact(target, "Target", label);
      this.renderTargetFact(
        target,
        "Range",
        `${range.startBp.toLocaleString()}..${range.endBp.toLocaleString()} · ${range.lengthBp.toLocaleString()} bp · ${range.strand}`,
      );
    } else {
      this.renderTargetFact(target, "Target", this.proposalSelectionNeedsReview
        ? RESELECT_PROPOSAL_RANGE : "No active Workbench selection");
    }
  }

  private renderTargetFact(parent: HTMLElement, label: string, value: string): void {
    const item = parent.createDiv({ cls: "molbio-model-proposal-target-fact" });
    item.createSpan({ text: label });
    item.createEl("strong", { text: value });
  }

  private renderAdapterReadiness(parent: HTMLElement): void {
    const readiness = this.modelAdapterReadiness();
    const headingId = `molbio-model-proposal-readiness-heading-${++modelReadinessHeadingId}`;
    const section = parent.createDiv({
      cls: "molbio-model-proposal-readiness",
      attr: { role: "region", "aria-labelledby": headingId },
    });
    const header = section.createDiv({ cls: "molbio-model-proposal-readiness-header" });
    header.createEl("h4", { text: "Model adapters", attr: { id: headingId } });
    header.createSpan({ text: "Evo, Carbon, and ESM run through reviewed Module Manager adapters." });
    const moduleBtn = header.createEl("button", {
      cls: "molbio-model-proposal-secondary-action molbio-model-proposal-module-manager-btn",
      text: "Modules",
      attr: {
        type: "button",
        "aria-label": "Modules: Open Module Manager to configure model adapters",
      },
    });
    moduleBtn.addEventListener("click", () => this.openModuleManager());

    const rows = section.createDiv({ cls: "molbio-model-proposal-readiness-rows" });
    for (const adapter of readiness) {
      const row = rows.createDiv({
        cls: `molbio-model-proposal-readiness-row is-${adapter.status}`,
      });
      row.dataset.moduleId = adapter.id;
      row.dataset.status = adapter.status;
      const title = row.createDiv({ cls: "molbio-model-proposal-readiness-title" });
      const icon = title.createSpan({ cls: "molbio-model-proposal-readiness-icon", attr: { "aria-hidden": "true" } });
      setIcon(icon, moduleRunIcon(adapter.id));
      addTooltipOnOverflow(title.createEl("strong", { cls: "molbio-model-proposal-readiness-name", text: adapter.label }), adapter.label);
      title.createSpan({ cls: "molbio-model-proposal-readiness-status", text: adapter.statusLabel });

      this.renderReadinessMeta(row, "Command", adapter.commandPath);
      // The state is a sentence about what to do next: it wraps instead of being cut.
      this.renderReadinessMeta(row, "State", adapter.detail, true);
      this.renderReadinessMeta(row, "Capabilities", adapter.capabilities.slice(0, 5).join(", ") || "model-sequence-proposal");
    }
  }

  /** A labelled value; a value that does not fit its cell shows in full as the app's tooltip. */
  private renderReadinessMeta(parent: HTMLElement, label: string, value: string, wraps = false): void {
    const item = parent.createDiv({ cls: wraps ? "molbio-model-proposal-readiness-meta is-wrapping" : "molbio-model-proposal-readiness-meta" });
    item.createSpan({ text: label });
    const code = item.createEl("code", { cls: "molbio-model-proposal-readiness-value", text: value });
    if (!wraps) addTooltipOnOverflow(code, value);
  }

  private modelAdapterReadiness(): ModelAdapterReadiness[] {
    const configuredModules = (this.pluginLike()?.settings?.moduleConfigs ?? [])
      .map((config) => normalizeLocalModuleConfig(config));
    const configuredById = new Map(configuredModules.map((config) => [config.id, config]));
    return builtinModuleRecipeConfigs()
      .filter((recipe) => recipe.outputArtifactTypes?.includes("model-sequence-proposal"))
      .map((recipe) => {
        const configured = configuredById.get(recipe.id);
        const source = configured ?? recipe;
        const contractOk =
          source.outputFormat === "json"
          && source.outputArtifactTypes?.includes("model-sequence-proposal") === true;
        let status: ModelAdapterReadinessStatus = "ready";
        let statusLabel = "Run ready";
        let detail = "Configured, locally approved, and ready for read-only preview.";
        if (!configured) {
          status = "recipe";
          statusLabel = "Recipe only";
          detail = "Add the Module Manager draft before running this adapter.";
        } else if (configured.enabled !== true) {
          status = "disabled";
          statusLabel = "Disabled";
          detail = "Enable this reviewed module before running it.";
        } else if (!isLocalModuleLocallyApproved(configured, { vaultRoot: getLocalModuleVaultRoot(this.app.vault.adapter) })) {
          status = "local-unapproved";
          statusLabel = "Local approval needed";
          detail = "Complete probe, fixture test, and local approval before running this adapter here.";
        } else if (!contractOk) {
          status = "contract-mismatch";
          statusLabel = "Contract mismatch";
          detail = "Adapter must return JSON with model-sequence-proposal output.";
        }
        return {
          id: recipe.id,
          label: configured?.label ?? recipe.label,
          commandPath: source.commandPath || recipe.commandPath,
          configured: !!configured,
          enabled: configured?.enabled === true,
          contractOk,
          status,
          statusLabel,
          detail,
          capabilities: source.capabilities ?? recipe.capabilities ?? [],
        };
      });
  }

  private openModuleManager(): void {
    const commands = (this.app as unknown as {
      commands?: { executeCommandById?: (id: string) => boolean };
    }).commands;
    const opened =
      commands?.executeCommandById?.("molbio:open-module-manager") === true
      || commands?.executeCommandById?.("open-module-manager") === true;
    if (!opened) notify.openFailed("Module manager");
  }

  private createDraftButton(
    parent: HTMLElement,
    label: string,
    iconName: string,
    model: ModelSequenceProposalModelId,
  ): void {
    const btn = parent.createEl("button", {
      cls: "molbio-model-proposal-secondary-action molbio-model-proposal-draft-btn",
      attr: { type: "button" },
    });
    const icon = btn.createSpan({ cls: "molbio-model-proposal-draft-icon", attr: { "aria-hidden": "true" } });
    setIcon(icon, iconName);
    btn.createSpan({ text: label });
    const initialDraft = this.buildDraftProposal(model);
    if (!initialDraft.ok) {
      btn.disabled = true;
      btn.setAttribute("aria-disabled", "true");
      btn.setAttribute("data-disabled-reason", initialDraft.reason);
      btn.setAttribute("aria-label", `${label}: ${initialDraft.reason}`);
    }
    btn.addEventListener("click", () => {
      const draft = this.buildDraftProposal(model);
      if (!draft.ok) {
        this.setStatus(draft.reason, "error");
        notify.warn(draft.reason);
        return;
      }
      this.proposalText = JSON.stringify(draft.proposal, null, 2);
      if (this.textareaEl) this.textareaEl.value = this.proposalText;
      this.parseAndPreview();
    });
  }

  private renderLocalModuleRunActions(parent: HTMLElement): void {
    const row = parent.createDiv({ cls: "molbio-model-proposal-run-actions" });
    row.createSpan({ cls: "molbio-model-proposal-draft-label", text: "Run adapter" });
    const modules = this.modelProposalModules();
    if (modules.length === 0) {
      row.createSpan({ cls: "molbio-model-proposal-run-empty", text: "No run-ready model adapters" });
      return;
    }

    for (const moduleConfig of modules) {
      for (const task of [undefined, ...(moduleConfig.capabilities?.includes("infill-sequence") ? ["infill-sequence" as const] : [])]) {
        const btn = row.createEl("button", {
          cls: "molbio-model-proposal-secondary-action molbio-model-proposal-run-btn",
          attr: {
            type: "button",
            "data-module-id": moduleConfig.id,
            "data-status": "ready",
          },
        });
        this.modelRunButtons.add(btn);
        const label = task ? `Fill selection with model (${moduleConfig.label})` : moduleConfig.label;
        btn.dataset.moduleLabel = label;
        const icon = btn.createSpan({ cls: "molbio-model-proposal-draft-icon", attr: { "aria-hidden": "true" } });
        setIcon(icon, moduleRunIcon(moduleConfig.id));
        btn.createSpan({ text: label });
        btn.removeAttribute("title");
        btn.setAttribute("aria-label", task ? label : `Run adapter ${moduleConfig.label}`);
        btn.addEventListener("click", () => {
          void this.runLocalModelModule(moduleConfig, btn, task);
        });
      }
    }
  }

  private renderMotifControls(parent: HTMLElement): void {
    const section = parent.createDiv({
      cls: "molbio-model-proposal-motif",
      attr: { "aria-label": "Motif constraints" },
    });
    section.createSpan({ cls: "molbio-model-proposal-draft-label", text: "Motif" });

    const kind = this.createMotifSelect<MotifConstraintKind>(section, "Kind", [
      ["protein-prosite", "Protein PROSITE"],
      ["dna-iupac", "DNA IUPAC"],
      ["dna-prosite-like", "DNA motif"],
    ], this.motifKind);
    kind.addEventListener("change", () => {
      this.motifKind = kind.value as MotifConstraintKind;
      this.motifScope = this.motifKind === "protein-prosite" ? "protein-window" : "selection";
      if (this.motifPatternEl) {
        this.motifPatternEl.placeholder = this.motifKind === "protein-prosite"
          ? "N-{P}-[ST]-{P}"
          : "ATG-N(2,4)-TAA";
      }
      this.scheduleParseAndPreview();
    });

    this.motifPatternEl = section.createEl("input", {
      cls: "molbio-model-proposal-motif-pattern",
      attr: {
        type: "text",
        spellcheck: "false",
        "aria-label": "Motif pattern",
        placeholder: "N-{P}-[ST]-{P}",
      },
    });
    this.motifPatternEl.addEventListener("input", () => {
      this.motifPattern = this.motifPatternEl?.value ?? "";
      this.scheduleParseAndPreview();
    });

    const mode = this.createMotifSelect<MotifConstraintMode>(section, "Mode", [
      ["require", "Require"],
      ["preserve", "Preserve"],
      ["avoid", "Avoid"],
    ], this.motifMode);
    mode.addEventListener("change", () => {
      this.motifMode = mode.value as MotifConstraintMode;
      this.scheduleParseAndPreview();
    });

    const scope = this.createMotifSelect<MotifConstraintScope>(section, "Scope", [
      ["protein-window", "AA window"],
      ["coding-feature", "CDS"],
      ["selection", "Selection"],
      ["selected-codons", "Codons"],
      ["whole-plasmid", "Whole"],
    ], this.motifScope);
    scope.addEventListener("change", () => {
      this.motifScope = scope.value as MotifConstraintScope;
      this.scheduleParseAndPreview();
    });

    const strand = this.createMotifSelect<MotifConstraintStrand>(section, "Strand", [
      ["top", "Top"],
      ["bottom", "Bottom"],
      ["both", "Both"],
    ], this.motifStrand);
    strand.addEventListener("change", () => {
      this.motifStrand = strand.value as MotifConstraintStrand;
      this.scheduleParseAndPreview();
    });

    const severity = this.createMotifSelect<MotifConstraintSeverity>(section, "Severity", [
      ["error", "Block"],
      ["warning", "Warn"],
    ], this.motifSeverity);
    severity.addEventListener("change", () => {
      this.motifSeverity = severity.value as MotifConstraintSeverity;
      this.scheduleParseAndPreview();
    });
  }

  private createMotifSelect<T extends string>(
    parent: HTMLElement,
    label: string,
    options: Array<[T, string]>,
    value: T,
  ): HTMLSelectElement {
    const select = parent.createEl("select", {
      cls: "molbio-model-proposal-motif-select",
      attr: { "aria-label": label },
    });
    for (const [optionValue, optionLabel] of options) {
      const option = select.createEl("option", { text: optionLabel, attr: { value: optionValue } });
      option.selected = optionValue === value;
    }
    return select;
  }

  private modelProposalModules(): LocalModuleConfig[] {
    return (this.pluginLike()?.settings?.moduleConfigs ?? [])
      .map((config) => normalizeLocalModuleConfig(config))
      .filter((config) =>
        isLocalModuleLocallyApproved(config, { vaultRoot: getLocalModuleVaultRoot(this.app.vault.adapter) })
        && config.outputFormat === "json"
        && config.outputArtifactTypes?.includes("model-sequence-proposal")
      );
  }

  private pluginLike(): ModelSequenceProposalPlugin | undefined {
    const registry = (this.app as unknown as { plugins?: { plugins?: Record<string, ModelSequenceProposalPlugin> } })
      .plugins?.plugins;
    return getMolBioPlugin<ModelSequenceProposalPlugin>(registry);
  }

  private async runLocalModelModule(
    moduleConfig: LocalModuleConfig,
    btn: HTMLButtonElement,
    task?: "infill-sequence",
  ): Promise<void> {
    clearObsidianTooltips();
    if (!this.file || !this.plasmid || !this.textareaEl || !this.statusEl) return;
    if (this.proposalSelectionNeedsReview) {
      this.setStatus(RESELECT_PROPOSAL_RANGE, "error");
      return;
    }
    // A programmatic or newly enabled button may start another run while the
    // previous request is still pending. Supersede it explicitly so only the
    // newest request owns UI publication.
    this.abortModelAdapterRun("Superseded by a newer model adapter preview.");
    const range = this.proposalSelection
      ? {
        start: this.proposalSelection.range.startBp,
        end: this.proposalSelection.range.endBp,
      }
      : null;
    const codingContext = range
      ? buildModelSequenceCodingContext(this.plasmid, range, {
        featureId: this.proposalSelection?.feature?.id ?? null,
      })
      : null;
    const requestResult = buildModelSequenceModuleRunRequest({
      moduleId: moduleConfig.id,
      task,
      capabilities: moduleConfig.capabilities,
      outputArtifactTypes: moduleConfig.outputArtifactTypes,
      filePath: this.file.path,
      plasmid: this.plasmid,
      selection: this.modelRequestSelection(),
      codingContext,
      motifConstraints: this.currentMotifConstraints(),
    });
    if (!requestResult.ok) {
      this.setStatus(requestResult.reason, "error");
      notify.warn(requestResult.reason);
      return;
    }
    const requestedMotifConstraints = this.currentMotifConstraints();

    const session = this.captureModalSession();
    const runGeneration = ++this.modelAdapterRunGeneration;
    const controller = new AbortController();
    this.modelAdapterAbortController = controller;
    const targetSignature = this.modelAdapterTargetSignature(this.file, this.proposalSelection);
    this.startModelAdapterTargetWatch(controller, targetSignature);
    this.runningModelAdapter = true;
    this.setAdapterRunButtonsBusy(true, btn);
    this.setStatus(`Running ${moduleConfig.label}…`, "info");
    try {
      const result = await runLocalModuleCommand(moduleConfig, {
        text: JSON.stringify(requestResult.request, null, 2),
        filename: "input.json",
      }, {
        signal: controller.signal,
        requireLocalApproval: true,
        vaultRoot: getLocalModuleVaultRoot(this.app.vault.adapter),
      });
      if (!this.isCurrentModelAdapterRun(session, runGeneration, controller, targetSignature)) return;
      if (!result.ok) {
        const diagnostic = result.stderr?.trim().slice(0, 500);
        this.setStatus(diagnostic || result.errors.join("; ") || "Model adapter run failed.", "error");
        return;
      }
      let raw: unknown;
      try {
        raw = JSON.parse(result.outputText);
      } catch (err) {
        throw new Error(`Adapter returned invalid JSON: ${err instanceof Error ? err.message : String(err)}`);
      }
      const parsed = parseModelSequenceProposal(raw);
      if (!parsed.ok) throw new Error(`Adapter proposal error: ${parsed.errors.join("; ")}`);
      const proposal = requestedMotifConstraints.length > 0
        ? { ...parsed.proposal, motifConstraints: requestedMotifConstraints }
        : parsed.proposal;
      const scope = validateModelSequenceModuleProposalScope(
        proposal, requestResult.target, this.plasmid, task,
        modelAdapterAuthorizedEditRange(requestResult.request.task, codingContext),
      );
      if (!scope.ok) throw new Error(scope.reason);
      const preview = previewModelSequenceProposal(this.plasmid, proposal, { filePath: this.file.path });
      if (!this.isCurrentModelAdapterRun(session, runGeneration, controller, targetSignature)) return;
      this.modelModuleEvidence = bindModelSequenceModuleEvidence(
        preview.sourceBoundProposal,
        moduleConfig.id,
        moduleConfig.label,
        result.attestation,
        result.durationMs,
      );
      this.proposalText = JSON.stringify(preview.sourceBoundProposal, null, 2);
      this.textareaEl.value = this.proposalText;
      this.selectedIndex = 0;
      this.parseAndPreview();
      this.setStatus(
        `${moduleConfig.label}: ${preview.validPreviewCount}/${preview.proposalCount} candidates valid.`,
        "success",
      );
    } catch (err) {
      if (!this.isModalSessionCurrent(session)) return;
      if (controller.signal.aborted) {
        if (this.modelAdapterAbortController === controller) {
          this.setStatus(abortReasonMessage(controller.signal), "info");
        }
        return;
      }
      if (!this.isCurrentModelAdapterRun(session, runGeneration, controller, targetSignature)) return;
      console.warn("[molbio] model adapter preview failed", err);
      this.setStatus(err instanceof Error ? err.message : String(err), "error");
    } finally {
      if (this.modelAdapterAbortController === controller) {
        this.stopModelAdapterTargetWatch();
        this.modelAdapterAbortController = null;
        this.runningModelAdapter = false;
        if (this.isModalSessionCurrent(session)) this.setAdapterRunButtonsBusy(false);
      }
    }
  }

  private registerModelTargetInvalidationHooks(): void {
    const invalidateChangedFile = (changed: unknown): void => {
      const path = changed && typeof changed === "object" && "path" in changed
        ? String((changed as { path?: unknown }).path ?? "")
        : "";
      if (path && path === this.file?.path) {
        this.abortModelAdapterRun("Model adapter preview cancelled because the target note changed.");
      }
    };
    this.modelTargetEventRefs.push(this.app.vault.on("modify", invalidateChangedFile));
    this.modelTargetEventRefs.push(this.app.vault.on("delete", invalidateChangedFile));
    this.modelTargetEventRefs.push(this.app.vault.on("rename", (changed, oldPath) => {
      if (oldPath === this.file?.path || changed.path === this.file?.path) {
        this.abortModelAdapterRun("Model adapter preview cancelled because the target note moved.");
      }
    }));
  }

  private startModelAdapterTargetWatch(controller: AbortController, targetSignature: string): void {
    this.stopModelAdapterTargetWatch();
    this.modelAdapterTargetWatchTimer = window.setInterval(() => {
      if (controller.signal.aborted || this.modelAdapterAbortController !== controller) {
        this.stopModelAdapterTargetWatch();
        return;
      }
      if (this.currentModelAdapterTargetSignature() !== targetSignature) {
        controller.abort(createModelAdapterAbortError("Model adapter preview cancelled because the selected target changed."));
      }
    }, 150);
  }

  private stopModelAdapterTargetWatch(): void {
    if (this.modelAdapterTargetWatchTimer == null) return;
    window.clearInterval(this.modelAdapterTargetWatchTimer);
    this.modelAdapterTargetWatchTimer = null;
  }

  private abortModelAdapterRun(message: string): void {
    const controller = this.modelAdapterAbortController;
    this.stopModelAdapterTargetWatch();
    if (controller && !controller.signal.aborted) {
      controller.abort(createModelAdapterAbortError(message));
    }
  }

  private isCurrentModelAdapterRun(
    session: number,
    runGeneration: number,
    controller: AbortController,
    targetSignature: string,
  ): boolean {
    return (
      this.isModalSessionCurrent(session)
      && this.modelAdapterRunGeneration === runGeneration
      && this.modelAdapterAbortController === controller
      && !controller.signal.aborted
      && this.currentModelAdapterTargetSignature() === targetSignature
    );
  }

  private currentModelAdapterTargetSignature(): string {
    const currentFile = resolveActivePlasmidFile(this.app);
    const current = this.proposalSelection
      ? resolveActiveWorkbenchSelectionContext(this.app)
      : null;
    return this.modelAdapterTargetSignature(currentFile, current);
  }

  private modelAdapterTargetSignature(
    file: TFile | null,
    selection: WorkbenchAgentSelectionContext | null,
  ): string {
    return JSON.stringify({
      path: file?.path ?? null,
      featureId: selection?.feature?.id ?? null,
      start: selection?.range.startBp ?? null,
      end: selection?.range.endBp ?? null,
      strand: selection?.range.strand ?? null,
    });
  }

  private buildDraftProposal(model: ModelSequenceProposalModelId): ModelSequenceProposalDraftResult {
    if (this.proposalSelectionNeedsReview) return { ok: false, reason: RESELECT_PROPOSAL_RANGE };
    const selection = this.modelRequestSelection();
    const codingContext = this.plasmid && selection
      ? buildModelSequenceCodingContext(
        this.plasmid,
        { start: selection.startBp, end: selection.endBp },
        { featureId: selection.featureId ?? null },
      )
      : null;
    return buildModelSequenceProposalDraft({
      model,
      filePath: this.file?.path,
      plasmid: this.plasmid,
      selection,
      codingContext,
      motifConstraints: this.currentMotifConstraints(),
    });
  }

  private modelRequestSelection(): ModelSequenceRequestSelection | null {
    if (!this.proposalSelection) return null;
    return {
      startBp: this.proposalSelection.range.startBp,
      endBp: this.proposalSelection.range.endBp,
      featureId: this.proposalSelection.feature?.id ?? null,
      sequenceAvailable: this.proposalSelection.range.sequenceAvailable,
      sequencePreview: this.proposalSelection.range.sequencePreview ?? undefined,
      sequencePreviewTruncatedBp: this.proposalSelection.range.sequencePreviewTruncatedBp,
    };
  }

  private currentMotifConstraints(): MotifConstraint[] {
    const pattern = this.motifPattern.trim();
    if (!pattern) return [];
    const constraint: MotifConstraint = {
      label: this.motifKind === "protein-prosite" ? "Protein motif" : "DNA motif",
      kind: this.motifKind,
      pattern,
      mode: this.motifMode,
      scope: this.motifScope,
      severity: this.motifSeverity,
    };
    if (this.motifKind !== "protein-prosite") constraint.strand = this.motifStrand;
    return [constraint];
  }

  private parseAndPreview(): void {
    this.clearScheduledPreview();
    if (!this.statusEl || !this.previewEl || !this.plasmid || !this.file) return;
    this.heroNameEl?.setText(this.plasmid.name);
    this.renderTargetFacts();
    if (this.heroSummaryEl) {
      const count = plasmidFeatureCount(this.plasmid);
      this.heroSummaryEl.setText(`${this.plasmid.length.toLocaleString()} bp · ${count} feature${count === 1 ? "" : "s"} · ${this.file.path}`);
    }
    this.contentEl.classList.remove("has-preview-results");
    this.statusEl.empty();
    this.statusEl.removeClasses(["is-error", "is-success"]);
    this.previewEl.empty();
    this.parsed = null;

    const inputText = this.currentProposalText();
    const rawText = inputText.trim();
    if (!rawText) {
      this.openAdvancedDetails();
      this.setStatus("Paste model-sequence-proposal JSON to preview candidates.", "info");
      this.updateApplyState("Paste proposal JSON before applying.");
      return;
    }

    let raw: unknown;
    try {
      raw = JSON.parse(rawText);
    } catch (err) {
      this.openAdvancedDetails();
      this.setStatus(`Invalid JSON: ${err instanceof Error ? err.message : String(err)}`, "error");
      this.updateApplyState("Fix invalid JSON before applying.");
      return;
    }

    const parsed = parseModelSequenceProposal(raw);
    if (!parsed.ok) {
      this.openAdvancedDetails();
      this.setStatus(`Proposal error: ${parsed.errors.join("; ")}`, "error");
      this.updateApplyState("Fix proposal validation errors before applying.");
      return;
    }

    const uiMotifConstraints = this.currentMotifConstraints();
    const proposal = uiMotifConstraints.length > 0
      ? { ...parsed.proposal, motifConstraints: uiMotifConstraints }
      : parsed.proposal;

    let preview: ModelSequenceProposalPreviewResult;
    try {
      preview = previewModelSequenceProposal(this.plasmid, proposal, { filePath: this.file.path });
    } catch (err) {
      this.openAdvancedDetails();
      this.setStatus(err instanceof Error ? err.message : String(err), "error");
      this.updateApplyState("Fix target mismatch before applying.");
      return;
    }

    this.parsed = {
      inputText,
      jsonMotifConstraints: parsed.proposal.motifConstraints,
      raw,
      proposal: preview.sourceBoundProposal,
      preview,
      sourceBlock: this.reviewSourceBlock,
      moduleEvidence: matchingModelSequenceModuleEvidence(preview.sourceBoundProposal, this.modelModuleEvidence),
    };
    if (!preview.previews.some((entry) => entry.index === this.selectedIndex)) {
      this.selectedIndex = preview.previews[0]?.index ?? 0;
    }
    this.renderPreview(preview);
  }

  private scheduleParseAndPreview(): void {
    this.clearScheduledPreview();
    this.previewRefreshTimer = window.setTimeout(() => {
      this.previewRefreshTimer = null;
      this.parseAndPreview();
    }, 80);
    if (!this.applyingModelProposal) this.setStatus(UPDATING_PROPOSAL_PREVIEW, "info");
    this.updateApplyState(null);
  }

  private currentProposalText(): string {
    return this.textareaEl?.value ?? this.proposalText;
  }

  private matchesReviewedProposal(snapshot: ParsedProposalState): boolean {
    if (snapshot.inputText !== this.currentProposalText()) return false;
    const uiConstraints = this.currentMotifConstraints();
    const effectiveConstraints = uiConstraints.length > 0 ? uiConstraints : snapshot.jsonMotifConstraints;
    return JSON.stringify(effectiveConstraints) === JSON.stringify(snapshot.proposal.motifConstraints);
  }

  private clearScheduledPreview(): void {
    if (this.previewRefreshTimer == null) return;
    window.clearTimeout(this.previewRefreshTimer);
    this.previewRefreshTimer = null;
  }

  private setAdapterRunButtonsBusy(active: boolean, activeButton?: HTMLButtonElement): void {
    for (const button of this.modelRunButtons) {
      const label = button.dataset.moduleLabel ?? button.textContent?.trim() ?? "model adapter";
      if (active) {
        button.setAttribute("disabled", "true");
        button.setAttribute("aria-disabled", "true");
        if (button === activeButton) {
          button.setAttribute("aria-busy", "true");
          button.setAttribute("aria-label", `Running adapter ${label}`);
        } else {
          button.removeAttribute("aria-busy");
          button.dataset.disabledReason = "Another model adapter preview is running.";
          button.setAttribute("aria-label", `${label}: another model adapter preview is running`);
        }
        button.removeAttribute("title");
        continue;
      }

      button.removeAttribute("disabled");
      button.removeAttribute("aria-busy");
      button.removeAttribute("aria-disabled");
      delete button.dataset.disabledReason;
      button.removeAttribute("title");
      button.setAttribute("aria-label", `Run adapter ${label}`);
    }
  }

  private renderPreview(preview: ModelSequenceProposalPreviewResult): void {
    if (!this.statusEl || !this.previewEl) return;
    this.contentEl.classList.add("has-preview-results");
    this.previewEl.empty();
    const model = preview.model ?? "model";
    this.setStatus(`${model}: ${preview.validPreviewCount}/${preview.proposalCount} candidates valid.`, "success");

    if (preview.proposalWarnings.length > 0) {
      const warningList = this.previewEl.createDiv({ cls: "molbio-model-proposal-warnings" });
      warningList.createSpan({ text: "Warnings" });
      for (const warning of preview.proposalWarnings) {
        warningList.createEl("p", { text: warning });
      }
    }

    const list = this.previewEl.createDiv({ cls: "molbio-model-proposal-cards" });
    preview.previews.forEach((entry) => {
      const selected = entry.index === this.selectedIndex;
      const card = list.createEl("button", {
        cls: `molbio-model-proposal-card${selected ? " is-selected" : ""}${entry.ok ? "" : " is-invalid"}`,
        attr: {
          type: "button",
          "aria-pressed": selected ? "true" : "false",
        },
      });
      card.dataset.proposalIndex = String(entry.index);
      card.addEventListener("click", () => {
        if (this.selectedIndex === entry.index) return;
        this.selectedIndex = entry.index;
        this.updateSelectedPreview(preview);
      });
      const head = card.createDiv({ cls: "molbio-model-proposal-card-head" });
      head.createSpan({ cls: "molbio-model-proposal-card-title", text: entry.label });
      this.renderCandidateProvenanceBadge(head, entry);
      head.createSpan({
        cls: `molbio-model-proposal-card-status ${entry.ok ? "is-ok" : "is-error"}`,
        text: entry.ok ? "Preview" : "Blocked",
      });
      const meta = card.createDiv({ cls: "molbio-model-proposal-card-meta" });
      meta.createSpan({ text: entry.intent ?? "unknown" });
      if (entry.newLength != null) meta.createSpan({ text: `${entry.newLength.toLocaleString()} bp` });
      if (entry.delta != null) meta.createSpan({ text: `${entry.delta >= 0 ? "+" : ""}${entry.delta} bp` });
      if (entry.confidence != null) meta.createSpan({ text: `${Math.round(entry.confidence * 100)}%` });
      this.renderCandidateChangeBreakdown(card, entry);
      this.renderCandidateReviewStrip(card, entry);
      this.renderCandidateMotifResults(card, entry);
      this.renderCandidateSequenceDiff(card, entry);
      if (entry.rationale) {
        card.createEl("p", { cls: "molbio-model-proposal-rationale", text: entry.rationale });
      }
      if (entry.ok) {
        const impact = card.createDiv({ cls: "molbio-model-proposal-impact" });
        impact.createSpan({ text: `${entry.featuresUpdated?.length ?? 0} features affected` });
        impact.createSpan({ text: `${entry.featuresRemoved?.length ?? 0} removed` });
        if (entry.postSelection) {
          impact.createSpan({ text: `select ${entry.postSelection.absStart}..${entry.postSelection.absEnd}` });
        }
      } else {
        card.createEl("p", { cls: "molbio-model-proposal-error", text: entry.error ?? "Invalid proposal" });
      }
      if (entry.warnings.length > 0 || (entry.ok && entry.multipartChanges)) {
        const warnings = card.createDiv({ cls: "molbio-model-proposal-card-warnings" });
        for (const warning of entry.warnings) warnings.createSpan({ text: warning });
        if (entry.ok && entry.multipartChanges) {
          warnings.createSpan({ text: "Applying this edit may remove comments from joined annotations." });
        }
      }
    });

    const selected = this.selectedPreviewEntry(preview);
    this.codingContextHostEl = this.previewEl.createDiv({ cls: "molbio-model-proposal-coding-host" });
    this.renderSelectedCodingContext(this.codingContextHostEl, selected);
    this.codingContextHostEl.toggleClass("has-coding-context", this.codingContextHostEl.childElementCount > 0);
    this.updateApplyState(
      selected?.ok ? null : selected?.error ?? "Select a valid candidate before applying.",
    );
  }

  private selectedPreviewEntry(preview: ModelSequenceProposalPreviewResult): ModelSequenceProposalPreviewEntry | undefined {
    return preview.previews.find((entry) => entry.index === this.selectedIndex)
      ?? preview.previews[this.selectedIndex];
  }

  private updateSelectedPreview(preview: ModelSequenceProposalPreviewResult): void {
    if (!this.previewEl) return;
    const selected = this.selectedPreviewEntry(preview);
    const selectedIndex = selected?.index ?? this.selectedIndex;
    for (const card of Array.from(this.previewEl.querySelectorAll<HTMLButtonElement>(".molbio-model-proposal-card"))) {
      const isSelected = Number(card.dataset.proposalIndex) === selectedIndex;
      card.toggleClass("is-selected", isSelected);
      card.setAttribute("aria-pressed", isSelected ? "true" : "false");
    }
    if (this.codingContextHostEl) {
      this.codingContextHostEl.empty();
      this.renderSelectedCodingContext(this.codingContextHostEl, selected);
      this.codingContextHostEl.toggleClass("has-coding-context", this.codingContextHostEl.childElementCount > 0);
    }
    this.updateApplyState(
      selected?.ok ? null : selected?.error ?? "Select a valid candidate before applying.",
    );
  }

  private renderSelectedCodingContext(parent: HTMLElement, entry: ModelSequenceProposalPreviewEntry | undefined): void {
    const context = this.selectedCodingContext(entry);
    if (!context) return;

    const section = parent.createEl("section", {
      cls: "molbio-model-proposal-coding-context",
      attr: {
        role: "group",
        "aria-label": "Protein-coding context",
      },
    });
    const head = section.createDiv({ cls: "molbio-model-proposal-coding-context-head" });
    head.createSpan({ cls: "molbio-model-proposal-context-kicker", text: "Coding context" });
    head.createEl("strong", { cls: "molbio-model-proposal-context-feature", text: context.feature.name });
    head.createSpan({ cls: "molbio-model-proposal-context-chip", text: `${context.codingStrand} strand` });
    head.createSpan({
      cls: "molbio-model-proposal-context-chip",
      text: `NCBI table ${context.geneticCodeTable} · ${context.geneticCodeName}`,
    });
    if (context.importedTranslationValidated) {
      head.createSpan({ cls: "molbio-model-proposal-context-chip", text: "Imported translation verified" });
    }

    const summary = section.createDiv({ cls: "molbio-model-proposal-coding-summary" });
    this.renderCodingSummaryItem(summary, "Protein", formatCodingAaSummary(context));
    this.renderCodingSummaryItem(summary, "Codon", formatCodingCodonSummary(context));
    this.renderCodingSummaryItem(summary, "Genomic", `bp ${formatBpRange(context.codonWindow.genomicStart, context.codonWindow.genomicEnd)}`);
    this.renderCodingSummaryItem(
      summary,
      "Frame",
      `codon_start ${context.codonStart} · selection offset ${context.selection.codonStartOffset}..${context.selection.codonEndOffset}`,
    );

    const sequences = section.createDiv({ cls: "molbio-model-proposal-coding-sequences" });
    this.renderCodingSequenceItem(sequences, "Selected coding", context.selectedCodingSequence || "unknown");
    this.renderCodingSequenceItem(sequences, "Codon window", context.codonWindow.sequence || "unknown");
    this.renderCodingSequenceItem(sequences, "AA window", context.codonWindow.aminoAcids || "unknown");

    const codonMap = section.createDiv({
      cls: "molbio-model-proposal-codon-map",
      attr: { "aria-label": "Codon to protein mapping" },
    });
    const maxTokens = 6;
    for (const codon of context.codons.slice(0, maxTokens)) {
      const token = codonMap.createSpan({ cls: "molbio-model-proposal-codon-token" });
      token.createSpan({ cls: "molbio-model-proposal-codon-aa", text: codon.aminoAcid || "?" });
      token.createEl("code", { cls: "molbio-model-proposal-codon-bases", text: codon.codon || "…" });
      token.createSpan({
        cls: "molbio-model-proposal-codon-coord",
        text: formatBpRange(codon.genomicStart, codon.genomicEnd),
      });
    }
    const hiddenCodons = context.codons.length - maxTokens;
    if (hiddenCodons > 0) {
      codonMap.createSpan({ cls: "molbio-model-proposal-codon-more", text: `+${hiddenCodons} codons` });
    }
  }

  private selectedCodingContext(entry: ModelSequenceProposalPreviewEntry | undefined): ModelSequenceCodingContext | null {
    if (!this.plasmid) return null;
    const range = this.selectedCodingRange(entry);
    return range
      ? buildModelSequenceCodingContext(this.plasmid, range, {
        featureId: this.proposalSelection?.feature?.id
          ?? this.parsed?.proposal.target.range?.featureId
          ?? null,
      })
      : null;
  }

  private selectedCodingRange(entry: ModelSequenceProposalPreviewEntry | undefined): ModelSequenceRange | null {
    const request = entry?.request;
    if (request && "absStart" in request && "absEnd" in request) {
      return { start: request.absStart, end: request.absEnd };
    }
    const targetRange = this.parsed?.proposal.target.range;
    if (targetRange) return { start: targetRange.start, end: targetRange.end };
    if (this.proposalSelection) {
      return {
        start: this.proposalSelection.range.startBp,
        end: this.proposalSelection.range.endBp,
      };
    }
    return null;
  }

  private renderCodingSummaryItem(parent: HTMLElement, label: string, value: string): void {
    const item = parent.createSpan();
    item.createSpan({ text: label });
    item.createEl("strong", { text: value });
  }

  private renderCodingSequenceItem(parent: HTMLElement, label: string, value: string): void {
    const item = parent.createDiv({ cls: "molbio-model-proposal-coding-sequence" });
    item.createSpan({ text: label });
    item.createEl("code", { text: value });
  }

  private renderCandidateReviewStrip(card: HTMLElement, entry: ModelSequenceProposalPreviewEntry): void {
    const strip = card.createDiv({ cls: "molbio-model-proposal-review-strip" });
    this.renderReviewCell(strip, "Operation", formatPreviewOperation(entry));
    this.renderReviewCell(strip, "Target", formatPreviewTarget(entry));
    this.renderReviewCell(strip, "Result", formatPreviewResult(entry));
    this.renderReviewCell(strip, "Review", entry.ok ? "Ready" : "Blocked");
  }

  private renderCandidateProvenanceBadge(parent: HTMLElement, entry: ModelSequenceProposalPreviewEntry): void {
    const provenance = modelCandidateProvenance(entry.metadata);
    if (!provenance?.kind) return;
    const repaired = provenance.kind === "deterministically-repaired";
    const label = repaired
      ? `Repaired${provenance.recommended ? " · recommended" : ""}`
      : "Raw output";
    parent.createSpan({
      cls: `molbio-model-proposal-provenance-badge ${repaired ? "is-repaired" : "is-raw"}`,
      text: label,
      attr: {
        "aria-label": repaired
          ? `Deterministically repaired candidate${provenance.recommended ? ", recommended" : ""}; ${provenance.repairPatchCount.toLocaleString()} repair patch${provenance.repairPatchCount === 1 ? "" : "es"}`
          : "Raw model output candidate",
      },
    });
  }

  private renderCandidateChangeBreakdown(card: HTMLElement, entry: ModelSequenceProposalPreviewEntry): void {
    const provenance = modelCandidateProvenance(entry.metadata);
    if (
      !provenance ||
      provenance.aminoAcidChanges === undefined ||
      provenance.necessaryNucleotideChanges === undefined ||
      provenance.optionalCodonOptimizationChanges === undefined
    ) return;
    const breakdown = card.createDiv({
      cls: "molbio-model-proposal-change-breakdown",
      attr: { role: "group", "aria-label": "Model and codon change provenance" },
    });
    this.renderChangeBreakdownCell(
      breakdown,
      "AA changes",
      formatAminoAcidChangeSummary(provenance.aminoAcidChanges),
      "Amino-acid changes",
    );
    this.renderChangeBreakdownCell(
      breakdown,
      "Necessary DNA",
      formatNucleotideChangeSummary(provenance.necessaryNucleotideChanges),
      "Necessary nucleotide changes",
    );
    this.renderChangeBreakdownCell(
      breakdown,
      "Optional codons",
      formatNucleotideChangeSummary(provenance.optionalCodonOptimizationChanges),
      "Optional codon-optimization changes",
    );
  }

  private renderChangeBreakdownCell(parent: HTMLElement, label: string, value: string, ariaLabel: string): void {
    const cell = parent.createDiv({
      cls: "molbio-model-proposal-change-cell",
      attr: { "aria-label": `${ariaLabel}: ${value}` },
    });
    cell.createSpan({ text: label });
    cell.createEl("strong", { text: value });
  }

  private renderCandidateSequenceDiff(card: HTMLElement, entry: ModelSequenceProposalPreviewEntry): void {
    if (!entry.beforeSnippet && !entry.afterSnippet) return;
    const diff = card.createDiv({ cls: "molbio-model-proposal-sequence-diff" });
    this.renderSequenceDiffRow(diff, "Before", entry.beforeSnippet ?? "unknown");
    this.renderSequenceDiffRow(diff, "After", entry.afterSnippet ?? "unknown");
  }

  private renderCandidateMotifResults(card: HTMLElement, entry: ModelSequenceProposalPreviewEntry): void {
    if (!entry.motifResults?.length) return;
    const list = card.createDiv({ cls: "molbio-model-proposal-motif-results" });
    for (const result of entry.motifResults) {
      const item = list.createSpan({
        cls: `molbio-model-proposal-motif-result ${result.ok ? "is-ok" : result.severity === "warning" ? "is-warning" : "is-error"}`,
      });
      item.createSpan({ text: motifConstraintDisplayName(result.constraint) });
      item.createEl("strong", {
        text: result.ok ? `${result.candidateMatchCount} hit${result.candidateMatchCount === 1 ? "" : "s"}` : "blocked",
      });
    }
  }

  private renderSequenceDiffRow(parent: HTMLElement, label: string, value: string): void {
    const row = parent.createDiv({ cls: "molbio-model-proposal-sequence-diff-row" });
    row.createSpan({ text: label });
    row.createEl("code", { text: value });
  }

  private renderReviewCell(parent: HTMLElement, label: string, value: string): void {
    const cell = parent.createDiv({ cls: "molbio-model-proposal-review-cell" });
    cell.createSpan({ text: label });
    cell.createEl("strong", { text: value });
  }

  private updateApplyState(reason: string | null): void {
    if (!this.applyBtn || !this.statusEl) return;
    const effectiveReason = this.applyingModelProposal
      ? "Applying selected model proposal…"
      : this.previewRefreshTimer != null ? UPDATING_PROPOSAL_PREVIEW : reason;
    setButtonDisabledReason(this.applyBtn, !!effectiveReason, effectiveReason ?? "", this.statusEl);
    this.applyBtn.removeAttribute("title");
    if (this.applyingModelProposal) {
      this.applyBtn.setAttribute("aria-busy", "true");
    } else {
      this.applyBtn.removeAttribute("aria-busy");
    }
    this.applyBtn.setAttribute(
      "aria-label",
      effectiveReason ? `Apply selected: ${effectiveReason}` : "Apply selected",
    );
  }

  private setStatus(message: string, tone: "info" | "success" | "error" = "info"): void {
    if (!this.statusEl) return;
    this.statusEl.setText(message);
    this.statusEl.toggleClass("is-success", tone === "success");
    this.statusEl.toggleClass("is-error", tone === "error");
  }

  private openAdvancedDetails(): void {
    if (this.advancedEl) this.advancedEl.open = true;
  }

  private async pasteFromClipboard(): Promise<void> {
    const session = this.captureModalSession();
    try {
      const text = await navigator.clipboard?.readText?.();
      if (!this.isModalSessionCurrent(session)) return;
      if (!text) {
        notify.warn("Clipboard is empty or unavailable.");
        return;
      }
      this.proposalText = text;
      if (this.textareaEl) this.textareaEl.value = text;
      this.parseAndPreview();
    } catch {
      if (this.isModalSessionCurrent(session)) notify.copyFailed("manual");
    }
  }

  private async applySelected(): Promise<void> {
    if (this.applyingModelProposal) return;
    if (!this.file || !this.parsed || this.previewRefreshTimer != null) return;
    const parsedSnapshot = this.parsed;
    if (!this.matchesReviewedProposal(parsedSnapshot)) return;
    const selectedIndex = this.selectedIndex;
    const selected = this.selectedPreviewEntry(parsedSnapshot.preview);
    if (!selected?.ok) {
      notify.warn("Select a valid model proposal before applying.");
      return;
    }

    const file = this.file;
    const proposal = parsedSnapshot.proposal;
    const session = this.captureModalSession();
    let logSummary = "";
    let label = selected.label;
    let model = proposal.model ?? "model";
    let sourcePath: string | undefined;
    let sourceRevision: VaultRevision | undefined;
    let sequenceCommitRevision: VaultRevision | undefined;
    let sourcePrivacy: ModelSequenceDecisionSourcePrivacy | undefined;
    let appliedEntry: ModelSequenceProposalPreviewEntry | undefined;
    let changedReview: { plasmid: Plasmid; block: string } | undefined;
    let transactionSource: string | undefined;
    const unsavedEditor = new Error("This note has unsaved changes. Save it, then review the proposal again.");
    let multipartNote = "";
    let sourceId = this.plasmid?.id;
    let featureName: string | undefined;
    let plasmidName = this.plasmid?.name ?? proposal.target.plasmidName ?? file.basename;
    let reportFile: TFile | undefined;
    let committed = false;
    const followPins: Array<() => void> = [];
    this.applyingModelProposal = true;
    this.setStatus("Applying selected model proposal…", "info");
    this.updateApplyState("Applying selected model proposal…");
    try {
      try {
        await atomicProcessVaultText(this.app, file, (source) => {
          transactionSource = source;
          sourcePath = file.path;
          sourceRevision = computeVaultRevision(source);
          sourcePrivacy = classifyModelSequenceDecisionSourcePrivacy(source);
          const block = extractPlasmidBlockBody(source);
          const liveParse = parsePlasmidBlock(block);
          if (!liveParse.ok) {
            throw new Error(`Plasmid block parse error: ${liveParse.errors.map((e) => e.message).join("; ")}`);
          }
          if (block !== parsedSnapshot.sourceBlock) {
            changedReview = { plasmid: liveParse.plasmid, block };
            throw new Error("The note changed since the review. Review the refreshed preview before applying.");
          }
          const result = applyModelSequenceProposal(liveParse.plasmid, proposal, selectedIndex, {
            filePath: file.path,
          });
          logSummary = result.logSummary;
          label = result.entry.label;
          model = proposal.model ?? "model";
          appliedEntry = result.preview;
          multipartNote = appliedEntry.multipartChanges?.notices.length
            ? ` ${appliedEntry.multipartChanges.notices.join(" ")}` : "";
          sourceId = liveParse.plasmid.id;
          const featureId = proposal.target.range?.featureId;
          if (featureId) featureName = liveParse.plasmid.features.find((feature) => feature.id === featureId)?.name;
          plasmidName = liveParse.plasmid.name;
          let updated: string;
          if (result.entry.request) {
            const editPreview = previewSequenceEdit(liveParse.plasmid, result.entry.request);
            updated = applySequenceEditToSource(source, editPreview);
            followPins.push(() => followPinsThroughEdits(this.app, file.path, [editPreview], liveParse.plasmid.features));
          } else {
            const featureChanges = featureChangesForPlasmidTransform(
              liveParse.plasmid.features,
              result.nextPlasmid.features,
            );
            updated = applyPlasmidTransformToSource(source, result.nextPlasmid, featureChanges);
            if (result.nextPlasmid.sequence !== liveParse.plasmid.sequence) {
              followPins.push(() => dropPinsForRewrite(this.app, file.path, liveParse.plasmid.features));
            }
          }
          sequenceCommitRevision = computeVaultRevision(updated);
          return updated;
        }, {
          beforeCommit: () => {
            if (!this.isModalSessionCurrent(session) || this.file !== file
              || this.selectedIndex !== selectedIndex || !this.matchesReviewedProposal(parsedSnapshot)) {
              throw new Error("The proposal changed before it could be applied. Review the updated preview and try again.");
            }
            if (transactionSource !== undefined && openEditorsDiffer(this.app, file.path, transactionSource)) {
              throw unsavedEditor;
            }
          },
        });
        committed = true;
        followPins.forEach((follow) => follow());
      } catch (err) {
        if (!this.isModalSessionCurrent(session)) return;
        if (changedReview) {
          this.refreshReviewSelection(changedReview.plasmid);
          this.plasmid = changedReview.plasmid;
          this.reviewSourceBlock = changedReview.block;
          this.parseAndPreview();
          this.setStatus((err as Error).message, "error");
          notify.warn((err as Error).message);
          return;
        }
        if (err === unsavedEditor) {
          this.setStatus(unsavedEditor.message, "error");
          notify.warn(unsavedEditor.message);
          return;
        }
        this.setStatus(`Apply failed: ${err instanceof Error ? err.message : String(err)}`, "error");
        notify.errorAction("MolBio: apply model proposal", err, "Review the proposal JSON and current plasmid sequence.");
        return;
      }

      try {
        if (!sourcePath || !sourceRevision || !sequenceCommitRevision || !appliedEntry || !sourcePrivacy) {
          throw new Error("The committed edit did not return complete revision evidence.");
        }
        const persisted = await persistModelSequenceDecision(this.app, file, {
          sourcePath,
          sourceId,
          plasmidName,
          featureName,
          proposal,
          selectedIndex,
          selected: appliedEntry,
          sourceRevision,
          sequenceCommitRevision,
          sourcePrivacy,
          moduleEvidence: parsedSnapshot.moduleEvidence,
          completedAt: new Date().toISOString(),
          actor: "user",
        }, `${model}: ${label} (${logSummary})${multipartNote}`,
        (app, note, action, detail, by, metadata) => logActivity(app, note, action, detail, by, metadata, undefined, {
          canAppend: (source) => !openEditorsDiffer(app, note.path, source),
        }));
        reportFile = persisted.reportFile;
        if (persisted.reportError) {
          console.warn("[molbio] model proposal applied but decision report save failed", persisted.reportError);
          notify.warn("Model proposal was applied, but its reviewed-decision report could not be saved.");
        }
        if (!persisted.activityPersisted) {
          notify.warn("Model proposal was applied, but its activity entry could not be recorded.");
        }
      } catch (err) {
        // The sequence mutation is already committed. Audit persistence must
        // never turn this into an apparent apply failure or invite a retry.
        console.warn("[molbio] model proposal applied but durable decision recording failed", err);
        notify.warn("Model proposal was applied, but its durable decision record could not be completed.");
      }

      try {
        notify.ok(`Applied model proposal: ${label}${multipartNote}`);
        this.onApplied?.();
      } catch (err) {
        // A host refresh callback is post-commit integration, not part of the
        // vault transaction.
        console.warn("[molbio] model proposal post-apply callback failed", err);
      }
      if (this.isModalSessionCurrent(session)) {
        this.close();
        if (reportFile) {
          try {
            await this.app.workspace.getLeaf("tab").openFile(reportFile, { active: true });
          } catch {
            notify.warn(`Model decision report saved at ${reportFile.path}. Open it from the Notebook.`);
          }
        }
      }
    } finally {
      this.applyingModelProposal = false;
      // A controller can be reopened while the previous session's committed
      // write/logging tail is still settling. Reconcile whichever Apply
      // button is currently mounted so the new session is not left disabled
      // by the old session's busy flag.
      if (this.applyBtn?.isConnected && (!committed || !this.isModalSessionCurrent(session))) {
        const current = this.parsed ? this.selectedPreviewEntry(this.parsed.preview) : undefined;
        this.updateApplyState(
          current?.ok ? null : current?.error ?? "Select a valid candidate before applying.",
        );
      }
    }
  }
}

export function openModelSequenceProposalModal(app: App, opts: Omit<ModelSequenceProposalModalOptions, "app"> = {}): void {
  new ModelSequenceProposalModal({ app, ...opts }).open();
}

function formatPreviewOperation(entry: ModelSequenceProposalPreviewEntry): string {
  const intent = entry.intent ?? entry.request?.intent ?? "unknown";
  if (intent === "set-sequence") return "Set sequence";
  return intent
    .split("-")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

function formatPreviewTarget(entry: ModelSequenceProposalPreviewEntry): string {
  const request = entry.request;
  if (!request) return "No executable edit";
  if (request.intent === "set-sequence") return "Whole plasmid";
  return `${request.absStart.toLocaleString()}..${request.absEnd.toLocaleString()}`;
}

function formatPreviewResult(entry: ModelSequenceProposalPreviewEntry): string {
  if (!entry.ok) return "Blocked";
  const length = entry.newLength != null ? `${entry.newLength.toLocaleString()} bp` : "Unknown length";
  if (entry.delta == null || entry.delta === 0) return length;
  return `${length} (${entry.delta > 0 ? "+" : ""}${entry.delta.toLocaleString()} bp)`;
}

function formatCodingAaSummary(context: ModelSequenceCodingContext): string {
  const start = context.selection.codonStartIndex;
  const end = context.selection.codonEndIndex;
  const aminoAcids = context.codonWindow.aminoAcids || "?";
  return start === end
    ? `AA ${start.toLocaleString()} ${aminoAcids}`
    : `AA ${start.toLocaleString()}-${end.toLocaleString()} ${aminoAcids}`;
}

function formatCodingCodonSummary(context: ModelSequenceCodingContext): string {
  const start = context.selection.codonStartIndex;
  const end = context.selection.codonEndIndex;
  const codons = context.codons.map((codon) => codon.codon).filter(Boolean);
  const visible = codons.slice(0, 3).join(" ");
  const suffix = codons.length > 3 ? ` +${codons.length - 3}` : "";
  return start === end
    ? `#${start.toLocaleString()} ${visible || context.codonWindow.sequence || "unknown"}`
    : `#${start.toLocaleString()}-${end.toLocaleString()} ${visible}${suffix}`;
}

function formatBpRange(start: number, end: number): string {
  return `${start.toLocaleString()}..${end.toLocaleString()}`;
}

function modelCandidateProvenance(metadata: Record<string, unknown> | undefined): ModelCandidateProvenance | null {
  if (!metadata) return null;
  const roots = [metadata.esm, metadata.carbon, metadata.evo2, metadata]
    .map(asRecord)
    .filter((value): value is Record<string, unknown> => value !== null);
  const source = roots.find((value) =>
    value.candidateKind === "raw-model" ||
    value.candidateKind === "deterministically-repaired" ||
    Array.isArray(value.aminoAcidChanges) ||
    Array.isArray(value.necessaryNucleotideChanges) ||
    Array.isArray(value.optionalCodonOptimizationChanges)
  );
  if (!source) return null;
  const kind = source.candidateKind === "raw-model" || source.candidateKind === "deterministically-repaired"
    ? source.candidateKind
    : undefined;
  return {
    kind,
    recommended: source.recommended === true,
    repairPatchCount: Array.isArray(source.repairPatches) ? source.repairPatches.length : 0,
    ...(Array.isArray(source.aminoAcidChanges) ? { aminoAcidChanges: source.aminoAcidChanges } : {}),
    ...(Array.isArray(source.necessaryNucleotideChanges)
      ? { necessaryNucleotideChanges: source.necessaryNucleotideChanges }
      : {}),
    ...(Array.isArray(source.optionalCodonOptimizationChanges)
      ? { optionalCodonOptimizationChanges: source.optionalCodonOptimizationChanges }
      : {}),
  };
}

function formatAminoAcidChangeSummary(changes: unknown[]): string {
  if (changes.length === 0) return "None";
  const details = changes.slice(0, 2).map((change) => {
    const value = asRecord(change);
    if (!value) return "change";
    const before = boundedMetadataToken(value.before, 2);
    const after = boundedMetadataToken(value.after, 2);
    const index = boundedPositiveInteger(value.aminoAcidIndex);
    return before && after ? `${before}${index ?? ""}→${after}` : "change";
  });
  return `${changes.length.toLocaleString()} · ${details.join(", ")}${changes.length > details.length ? "…" : ""}`;
}

function formatNucleotideChangeSummary(changes: unknown[]): string {
  if (changes.length === 0) return "None";
  const details = changes.slice(0, 2).map((change) => {
    const value = asRecord(change);
    if (!value) return "change";
    const before = boundedMetadataToken(value.beforeCodon ?? value.before, 8);
    const after = boundedMetadataToken(value.afterCodon ?? value.after, 8);
    return before && after ? `${before}→${after}` : "change";
  });
  return `${changes.length.toLocaleString()} · ${details.join(", ")}${changes.length > details.length ? "…" : ""}`;
}

function boundedMetadataToken(value: unknown, maxLength: number): string {
  if (typeof value !== "string") return "";
  return value.replace(/\s+/g, "").slice(0, maxLength);
}

function boundedPositiveInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function moduleRunIcon(moduleId: string): string {
  return modelSequenceModelMetadata(moduleId).icon;
}

function abortReasonMessage(signal: AbortSignal): string {
  const reason = signal.reason;
  if (reason instanceof Error && reason.message.trim()) return reason.message;
  return "Model adapter preview cancelled.";
}
