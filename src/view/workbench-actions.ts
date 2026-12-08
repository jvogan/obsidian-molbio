import { App, TFile, WorkspaceLeaf, setIcon } from "obsidian";
import type { Feature, Plasmid, Strand } from "../plasmid/types";
import { getMolBioPlugin, resolveMolBioCommandId } from "../plugin-id";
import {
  type ActivePlasmidScope,
  type ScopedViewTarget,
  withActivePlasmidScope,
} from "./active-plasmid-scope";
import {
  SEQUENCE_SELECTION_ACTION_DESCRIPTORS,
} from "./workbench-action-vocabulary";
import { notify } from "../util/notify";
import { createFormDraft } from "../util/form-draft";
import {
  createWorkbenchFeatureSelection,
  createWorkbenchRangeSelection,
  resolveWorkbenchFeatureSelection,
  type WorkbenchSelectionContract,
  type WorkbenchSelectionSource,
} from "./molecular-workbench-state";

export type WorkflowStage =
  | "Start"
  | "Annotate"
  | "Run"
  | "Visualize"
  | "Organize and export";

// "range" is the base-range drag handoff from the sequence pane to the
// circular map. It is a transient, non-selecting highlight: it never resolves
// to a feature/enzyme/primer and never mutates feature-selection state on
// either side. `resolveHandoff` treats it as a no-op (the range path is
// consumed directly by PlasmidView.highlightRangeFromExternal, not routed
// through the sequence container's feature/restriction/primer events).
//
// "clear" is a deselect-all signal, fired by a genuine user gesture that clears
// one surface (map-background click, or Escape in the sequence pane) so the
// other synced surface clears too. It carries no feature/enzyme/range payload.
// Receivers clear idempotently and must not re-dispatch (only the originating
// user gesture dispatches), so there is no echo loop. File-scoped via
// `filePath` like every other handoff.
export type SelectionHandoffKind = "feature" | "restriction" | "primer" | "range" | "clear";
export type SelectionHandoffSource = "panel" | "map" | "feature-list" | "sequence" | "jump";

export interface SelectionHandoff {
  kind: SelectionHandoffKind;
  source: SelectionHandoffSource;
  filePath: string;
  /** Workbench panes keep their own selection; other surfaces still receive this handoff. */
  originWorkbench?: boolean;
  feature?: Pick<Feature, "id" | "name" | "start" | "end" | "strand" | "type">;
  featureId?: string;
  yamlIndex?: number;
  enzyme?: string;
  restrictId?: string;
  primerName?: string;
  /**
   * Absolute 1-based base-range carried by a `kind: "range"` handoff.
   * `start`/`end` are absolute plasmid positions (already converted out of the
   * sequence view's range-offset space, origin-wrap handled: on a circular
   * plasmid a wrapping selection has `start > end`). `strand` is informational
   * (the band is drawn on the shared backbone ring regardless of strand).
   */
  range?: { start: number; end: number; strand?: Strand; label?: string };
}

export const MOLBIO_SELECTION_HANDOFF_EVENT = "molbio-selection-handoff";

export function dispatchSelectionHandoff(handoff: SelectionHandoff): void {
  document.dispatchEvent(
    new CustomEvent<SelectionHandoff>(MOLBIO_SELECTION_HANDOFF_EVENT, {
      detail: handoff,
      bubbles: false,
    }),
  );
}

export function workbenchSelectionToHandoff(
  selection: WorkbenchSelectionContract,
  source: SelectionHandoffSource = selection.source.startsWith("map-")
    ? "map"
    : selection.source === "feature-table"
      ? "feature-list"
      : "sequence",
): SelectionHandoff {
  if (selection.kind === "range") {
    return {
      kind: "range",
      source,
      filePath: selection.filePath,
      range: {
        start: selection.range.startBp,
        end: selection.range.endBp,
        strand: selection.range.strand === "+" ? 1 : selection.range.strand === "-" ? -1 : 0,
        label: selection.range.label,
      },
    };
  }
  return {
    kind: "feature",
    source,
    filePath: selection.filePath,
    featureId: selection.featureId,
    yamlIndex: selection.yamlIndex,
    feature: {
      id: selection.identity.id ?? undefined,
      name: selection.identity.name,
      start: selection.identity.startBp,
      end: selection.identity.endBp,
      strand: selection.identity.strand,
      type: selection.identity.type,
    },
  };
}

export function selectionHandoffToWorkbenchSelection(
  handoff: SelectionHandoff,
  features: readonly Feature[],
  featureIdForIndex: (feature: Feature, index: number) => string,
): WorkbenchSelectionContract | null {
  if (handoff.kind === "range" && handoff.range) {
    return createWorkbenchRangeSelection({
      filePath: handoff.filePath,
      source: handoffSourceToWorkbenchSource(handoff.source),
      range: {
        startBp: handoff.range.start,
        endBp: handoff.range.end,
        strand: handoff.range.strand === 1 ? "+" : handoff.range.strand === -1 ? "-" : "both",
        source: handoffSourceToWorkbenchSource(handoff.source),
        kind: "range",
        label: handoff.range.label,
      },
    });
  }
  if (handoff.kind !== "feature" || !handoff.feature) return null;
  const source = handoffSourceToWorkbenchSource(handoff.source);
  const matched = matchFeatureByIdentity([...features], handoff.feature);
  if (!matched) return null;
  const resolvedIndex = features.findIndex((feature) => feature === matched);
  if (resolvedIndex < 0) return null;
  const explicitIndex = typeof handoff.yamlIndex === "number" && Number.isFinite(handoff.yamlIndex)
    ? Math.max(0, Math.floor(handoff.yamlIndex))
    : -1;
  const seedIndex = explicitIndex >= 0
    && explicitIndex < features.length
    && features[explicitIndex] === matched
    ? explicitIndex
    : resolvedIndex;
  const seed = createWorkbenchFeatureSelection({
    filePath: handoff.filePath,
    source,
    featureId: handoff.featureId ?? featureIdForIndex(features[seedIndex], seedIndex),
    yamlIndex: seedIndex,
    feature: features[seedIndex],
  });
  // Return the canonical selection rebuilt against the live feature order.
  // Returning `seed` as is would keep an id generated from a stale yamlIndex when
  // an id-less feature moved between surfaces, so the receiving Workbench could
  // fail its own resolution and clear a valid selection.
  const resolved = resolveWorkbenchFeatureSelection(features, seed, featureIdForIndex);
  if (!resolved) return null;
  return createWorkbenchFeatureSelection({
    filePath: handoff.filePath,
    source,
    featureId: resolved.featureId,
    yamlIndex: resolved.index,
    feature: resolved.feature,
  });
}

function handoffSourceToWorkbenchSource(source: SelectionHandoffSource): WorkbenchSelectionSource {
  if (source === "map") return "map-circular";
  if (source === "feature-list" || source === "panel") return "feature-table";
  if (source === "sequence" || source === "jump") return "sequence";
  return "external";
}

export interface ActionAvailability {
  enabled: boolean;
  reason?: string;
  active?: boolean;
  visible?: boolean;
}

export type WorkbenchActionId =
  | "guided-workflow"
  | "open-molecular-workbench"
  | "open-inventory"
  | "open-freezer-map"
  | "open-plate-map"
  | "open-library"
  | "open-notebook-index"
  | "open-module-manager"
  | "open-agent-terminal"
  | "new-notebook-entry"
  | "primer-library"
  | "show-lineage"
  | "create-plasmid"
  | "create-length-map"
  | "create-plasmid-from-sample"
  | "import-sequence-into-note"
  | "import-genbank"
  | "import-fasta"
  | "import-accession"
  | "open-feature-library"
  | "add-feature"
  | "auto-annotate"
  | "find-orfs"
  | "find-feature"
  | "simulate-digest"
  | "design-primers"
  | "molecular-calculators"
  | "find-crispr-guides"
  | "simulate-pcr"
  | "linear-restriction-map"
  | "ligate-fragments"
  | "gibson-assembly"
  | "golden-gate-assembly"
  | "gateway"
  | "design-sdm"
  | "create-cloning-canvas"
  | "import-ab1"
  | "compare-plasmids"
  | "align-sequences"
  | "multi-sequence-alignment"
  | "open-msa-builder"
  | "open-vault-alignment"
  | "compare-msa-trees"
  | "optimize-codons"
  | "batch-operations"
  | "sync-plasmid-metadata"
  | "design-review-packet"
  | "visualize-hub"
  | "excalidraw-export-active-note"
  | "export-genbank"
  | "export-fasta"
  | "export-map-png"
  | "export-map-svg"
  | "export-feature-table-csv"
  | "sequence-search"
  | "sequence-jump"
  | "copy-selection"
  | "copy-selection-rc"
  | "copy-selection-fasta"
  | "create-rc-note-from-selection"
  | "reverse-complement-selection"
  | "translate-selection"
  | "reverse-translate-selection"
  | "bookmark-selection"
  | "create-feature-from-selection"
  | "create-primer-from-selection"
  | "design-primers-from-selection"
  | "pcr-from-selection"
  | "blast-selection"
  | "align-selection"
  | "replace-selection"
  | "insert-before-selection"
  | "insert-after-selection"
  | "delete-selection"
  | "feature-find-sequence"
  | "feature-zoom-map"
  | "feature-create-primer"
  | "feature-copy-sequence"
  | "feature-translate"
  | "feature-create-rc-note"
  | "feature-structure"
  | "feature-edit"
  | "feature-duplicate"
  | "feature-delete"
  | "welcome-create-sample"
  | "welcome-create-new"
  | "welcome-import"
  | "welcome-command-palette";

export interface ActionContext {
  app: App;
  currentFile?: TFile | null;
  currentPlasmid?: Plasmid | null;
  selectedFeature?: Feature | null;
  selectedFeatures?: Feature[];
  localHandlers?: Partial<Record<WorkbenchActionId, () => void>>;
  sourceWorkbench?: ScopedViewTarget | null;
  sourcePlasmidView?: ScopedViewTarget | null;
}

export interface WorkbenchAction {
  id: WorkbenchActionId;
  label: string;
  icon?: string;
  description?: string;
  stage?: WorkflowStage;
  commandId?: string;
  tone?: "primary" | "danger" | "secondary";
  availability?: (ctx: ActionContext) => ActionAvailability;
  /** Return false when an inline action could not open its destination. */
  run?: (ctx: ActionContext) => void | boolean;
}

/**
 * Newcomer-facing information architecture for the Workbench Cloning tab.
 *
 * The global action registry stays lifecycle-oriented because it also powers
 * the compact side-panel dock.  A user who deliberately chooses “Plan a
 * construct”, however, needs a decision tree: choose an assembly method first,
 * then prepare fragments or edit the sequence.  Keeping this small vocabulary
 * beside the canonical action ids prevents the Cloning tab from drifting into
 * a second command registry while still allowing clearer, task-specific copy.
 */
export interface CloningWorkflowGroup {
  id: "assemble" | "prepare" | "edit" | "plan";
  label: string;
  actions: ReadonlyArray<{
    actionId: WorkbenchActionId;
    label: string;
    description: string;
  }>;
}

export const CLONING_WORKFLOW_GROUPS: ReadonlyArray<CloningWorkflowGroup> = [
  {
    id: "assemble",
    label: "Choose an assembly method",
    actions: [
      {
        actionId: "gibson-assembly",
        label: "Gibson assembly",
        description: "Join overlapping DNA fragments without restriction sites.",
      },
      {
        actionId: "golden-gate-assembly",
        label: "Golden Gate",
        description: "Order multiple parts in one pot with Type IIS overhangs.",
      },
      {
        actionId: "ligate-fragments",
        label: "Restriction ligation",
        description: "Join restriction-cut or PCR fragments with compatible ends.",
      },
      {
        actionId: "gateway",
        label: "Gateway BP/LR",
        description: "Move att-flanked inserts between donor and destination vectors.",
      },
    ],
  },
  {
    id: "prepare",
    label: "Prepare fragments",
    actions: [
      {
        actionId: "design-primers",
        label: "Design primers",
        description: "Pick a primer pair for a feature or the selected range.",
      },
      {
        actionId: "simulate-pcr",
        label: "PCR",
        description: "Amplify a source region and preview the resulting fragment.",
      },
      {
        actionId: "simulate-digest",
        label: "Restriction digest",
        description: "Cut a source plasmid and inspect the resulting fragments.",
      },
    ],
  },
  {
    id: "edit",
    label: "Edit a sequence",
    actions: [
      {
        actionId: "design-sdm",
        label: "Site-directed mutagenesis",
        description: "Introduce a targeted sequence change with a primer pair.",
      },
      {
        actionId: "find-crispr-guides",
        label: "CRISPR guides",
        description: "Find Cas9 or Cas13 guide sites on the active sequence.",
      },
      {
        actionId: "optimize-codons",
        label: "Codon optimize",
        description: "Adapt a CDS for an expression host without changing its protein.",
      },
    ],
  },
  {
    id: "plan",
    label: "Plan a multi-step strategy",
    actions: [
      {
        actionId: "create-cloning-canvas",
        label: "Plan on a canvas",
        description: "Generate a movable Obsidian Canvas with sources, assembly, and QC steps.",
      },
    ],
  },
];

const ALWAYS_ENABLED: ActionAvailability = { enabled: true };
const HIDDEN: ActionAvailability = { enabled: false, visible: false };
let renderWorkbenchActionDescriptionId = 0;

function requiresPlasmid(ctx: ActionContext): ActionAvailability {
  return ctx.currentFile && ctx.currentPlasmid
    ? ALWAYS_ENABLED
    : { enabled: false, reason: "Open a plasmid note first." };
}

function requiresSequence(ctx: ActionContext): ActionAvailability {
  if (!ctx.currentFile || !ctx.currentPlasmid) {
    return { enabled: false, reason: "Open a plasmid note first." };
  }
  return ctx.currentPlasmid.sequence
    ? ALWAYS_ENABLED
    : { enabled: false, reason: "Add a sequence to this plasmid first." };
}

function requiresFeature(ctx: ActionContext): ActionAvailability {
  return ctx.selectedFeature
    ? ALWAYS_ENABLED
    : { enabled: false, reason: "Select a feature first." };
}

function requiresFeatureWithSequence(ctx: ActionContext): ActionAvailability {
  const featureState = requiresFeature(ctx);
  if (!featureState.enabled) return featureState;
  return requiresSequence(ctx);
}

function requiresCircularFeature(ctx: ActionContext): ActionAvailability {
  const featureState = requiresFeature(ctx);
  if (!featureState.enabled) return featureState;
  return ctx.currentPlasmid?.topology === "circular" ? ALWAYS_ENABLED : HIDDEN;
}

function requiresFeatureCds(ctx: ActionContext): ActionAvailability {
  const base = requiresFeature(ctx);
  if (!base.enabled) return base;
  const type = ctx.selectedFeature?.type;
  if (type === "CDS" || type === "gene") return ALWAYS_ENABLED;
  return { enabled: false, reason: "Select a CDS or gene feature first." };
}

export function executeWorkbenchCommand(
  app: App,
  commandId: string,
  fallback?: string,
  scope?: ActivePlasmidScope | null,
): boolean {
  const workspace = (app as unknown as {
    workspace?: {
      setActiveLeaf?: (leaf: WorkspaceLeaf, params?: { focus?: boolean }) => void;
    };
  }).workspace;
  if (scope?.workbench?.leaf && typeof workspace?.setActiveLeaf === "function") {
    workspace.setActiveLeaf(scope.workbench.leaf, { focus: false });
  }
  const commandsApi = (app as unknown as {
    commands?: {
      commands?: Record<string, { checkCallback?: (checking: boolean) => boolean } | undefined>;
      executeCommandById?: (id: string) => boolean;
    };
  }).commands;
  const registered = commandsApi?.commands ?? {};
  const resolvedId = registered[commandId]
    ? commandId
    : resolveMolBioCommandId(registered, commandId);
  return withActivePlasmidScope(app, scope, () => {
    // Defensive: Obsidian's executeCommandById returns a truthy value even when a
    // checkCallback command aborts (its check returns false), so a command that
    // can't run in the current context would die silently and the `!ok` fallback
    // below would never fire. Consult checkCallback(true) first (side-effect-free
    // by Obsidian convention) so an un-runnable command surfaces the fallback
    // instead of nothing.
    const command = registered[resolvedId];
    const check = command?.checkCallback;
    if (typeof check === "function" && check(true) === false) {
      // These commands hide from the default palette but remain explicit
      // Workbench destinations. Their execution callbacks open the modal directly.
      if (commandId === "open-agent-terminal" || commandId === "review-model-sequence-proposal") {
        return check(false);
      }
      notify.warn(fallback ?? `This command is unavailable here: ${commandId}. Open the command palette to check its requirements.`);
      return false;
    }
    const ok = commandsApi?.executeCommandById?.(resolvedId);
    if (!ok) {
      notify.warn(fallback ?? `Could not open ${commandId}. Check that MolBio is enabled, then try the command palette.`);
    }
    return !!ok;
  });
}

/** The launcher for the Sanger trace import, in the Tools list and the Cloning tab. */
export const SANGER_VERIFY_LABEL = "Verify with Sanger traces…";
export const SANGER_VERIFY_DESCRIPTION = "Import one trace and check it against this construct.";
/** The multi-trace sibling: several traces, one aligned view. */
export const SANGER_ALIGN_LABEL = "Align multiple Sanger traces…";
export const SANGER_ALIGN_DESCRIPTION = "Align several traces to this construct in one view.";

/** Verifying a build needs a sequence to compare the reads against. */
export function sangerVerificationAvailability(
  file: TFile | null | undefined,
  plasmid: Plasmid | null | undefined,
): { enabled: boolean; reason: string } {
  if (!file || !plasmid) return { enabled: false, reason: "Open a plasmid with a sequence first." };
  if (!plasmid.sequence) return { enabled: false, reason: "Add a sequence to this plasmid first." };
  return { enabled: true, reason: "" };
}

/**
 * Open the existing Sanger trace import with this construct as the reference
 * (the same entry Home's "Sanger trace on <plasmid>" uses). Only the launcher
 * lives here; the import and the verification are unchanged.
 */
export function openSangerTraceImport(app: App, file: TFile | null | undefined): void {
  if (!file) return;
  const plugin = getMolBioPlugin<{ importSangerTrace?: (file: TFile) => void }>(
    (app as unknown as { plugins?: { plugins?: Record<string, { importSangerTrace?: (file: TFile) => void }> } }).plugins?.plugins,
  );
  if (plugin?.importSangerTrace) {
    plugin.importSangerTrace(file);
    return;
  }
  // The plain import command opens with no reference, so a trace could be saved without its parent: say so instead.
  notify.warn("Could not open the Sanger trace import for this plasmid. Check that MolBio is enabled.");
}

/** Open the Sanger builder with this construct as the reference for several traces. */
export function openSangerTraceAlignment(app: App, file: TFile | null | undefined): void {
  if (!file) return;
  const plugin = getMolBioPlugin<{ alignSangerTraces?: (file: TFile) => void }>(
    (app as unknown as { plugins?: { plugins?: Record<string, { alignSangerTraces?: (file: TFile) => void }> } }).plugins?.plugins,
  );
  if (plugin?.alignSangerTraces) {
    plugin.alignSangerTraces(file);
    return;
  }
  notify.warn("Could not open the Sanger MSA builder for this plasmid. Check that MolBio is enabled.");
}

/**
 * Assembly dialogs keep one saved draft each, shared by every plasmid. A draft
 * counts for the plasmid at `path` when one of its sources is that note. The
 * keys and shapes mirror the dialogs, which load on demand and do not export them.
 */
export function assemblyDraftActionIds(app: App, path: string | null | undefined): Set<WorkbenchActionId> {
  const found = new Set<WorkbenchActionId>();
  if (!path) return found;
  // Read only. Asking for a version here would clear a draft the dialog itself still opens, so
  // the version is checked by hand; an untouched opening form is not saved work.
  const read = <T extends { version?: number }>(key: string): T | null => {
    const draft = createFormDraft<T>(app, { key }).loadWithMeta();
    return draft && !draft.openingDefault && draft.state?.version === 1 ? draft.state : null;
  };
  const usesPath = (rows: ReadonlyArray<{ source?: string; sourcePath?: string }> | undefined): boolean =>
    Array.isArray(rows) && rows.some((row) => row.source === `vault:${path}` || row.sourcePath === path);
  if (usesPath(read<{ version?: number; fragments?: Array<{ source?: string; sourcePath?: string }> }>("molbio.draft.gibson.default")?.fragments)) found.add("gibson-assembly");
  if (usesPath(read<{ version?: number; entries?: Array<{ source?: string; sourcePath?: string }> }>("molbio.draft.golden-gate.default")?.entries)) found.add("golden-gate-assembly");
  const ligation = read<{ version?: number; backbonePlasmidPath?: string; insertPlasmidPath?: string }>("molbio.draft.ligation.default");
  if (ligation && (ligation.backbonePlasmidPath === path || ligation.insertPlasmidPath === path)) found.add("ligate-fragments");
  return found;
}

function actionContextScope(ctx: ActionContext): ActivePlasmidScope | undefined {
  if (!ctx.sourceWorkbench && !ctx.sourcePlasmidView && ctx.currentFile === undefined) {
    return undefined;
  }
  if (ctx.currentFile === null && !ctx.sourceWorkbench && !ctx.sourcePlasmidView) {
    return undefined;
  }
  return {
    file: ctx.currentFile,
    workbench: ctx.sourceWorkbench ?? null,
    plasmidView: ctx.sourcePlasmidView ?? null,
  };
}

export function executeWorkbenchAction(action: WorkbenchAction, ctx: ActionContext): boolean {
  const availability = action.availability?.(ctx) ?? ALWAYS_ENABLED;
  if (!availability.enabled) {
    if (availability.reason) {
      notify.warn(availability.reason);
    }
    return false;
  }
  const scope = actionContextScope(ctx);
  // Guard every run/handler path with try/catch so a throwing action
  // doesn't escape the click handler as an unhandled DOM-event exception.
  // We Notice the failure with the action label so the user sees a
  // recoverable message instead of a silent dead button.
  if (action.run) {
    try {
      return withActivePlasmidScope(ctx.app, scope, () => action.run!(ctx) !== false);
    } catch (err) {
      console.error(`[molbio] workbench action "${action.id}" threw:`, err);
      notify.error(action.label, err);
      return false;
    }
  }
  if (action.commandId) {
    try {
      return executeWorkbenchCommand(
        ctx.app,
        action.commandId,
        `Could not run “${action.label}” in the current context.`,
        scope,
      );
    } catch (err) {
      // Command registration and checkCallback hooks are third-party/plugin
      // boundaries and may throw. Match the run/local-handler contract: show
      // a recoverable error and report false so callers retain their surface.
      console.error(`[molbio] workbench command "${action.id}" threw:`, err);
      notify.error(action.label, err);
      return false;
    }
  }
  const handler = ctx.localHandlers?.[action.id];
  if (handler) {
    try {
      return withActivePlasmidScope(ctx.app, scope, () => {
        handler();
        return true;
      });
    } catch (err) {
      console.error(`[molbio] workbench handler "${action.id}" threw:`, err);
      notify.error(action.label, err);
      return false;
    }
  }
  return false;
}

export function renderWorkbenchActionButton(
  parent: HTMLElement,
  action: WorkbenchAction,
  ctx: ActionContext,
  opts: {
    compact?: boolean;
    extraClass?: string;
    showDescription?: boolean;
    /** Opt-in native hover help for surfaces that visually suppress descriptions. */
    nativeTitle?: boolean;
    allowDisabledClicks?: boolean;
    onExecuted?: (succeeded: boolean) => void;
  } = {},
): HTMLButtonElement {
  const availability = action.availability?.(ctx) ?? ALWAYS_ENABLED;
  const btn = parent.createEl("button", {
    cls: [
      "molbio-workbench-btn",
      opts.compact ? "molbio-workbench-btn--compact" : "",
      action.tone === "primary" ? "molbio-workbench-btn--primary" : "",
      action.tone === "danger" ? "molbio-workbench-btn--danger" : "",
      opts.extraClass ?? "",
    ].filter(Boolean).join(" "),
    attr: { type: "button" },
  });

  if (action.icon) {
    const iconWrap = btn.createSpan({ cls: "molbio-workbench-btn-icon" });
    setIcon(iconWrap, action.icon);
  }

  const textWrap = btn.createSpan({ cls: "molbio-workbench-btn-copy" });
  textWrap.createSpan({ cls: "molbio-workbench-btn-label", text: action.label });
  const disabledReason = availability.enabled ? "" : availability.reason ?? "";
  const descriptionText = disabledReason || action.description;
  if (opts.showDescription && descriptionText) {
    const desc = textWrap.createSpan({
      cls: "molbio-workbench-btn-desc",
      text: descriptionText,
    });
    const describedBy = `molbio-workbench-desc-${action.id}-${++renderWorkbenchActionDescriptionId}`;
    desc.id = describedBy;
    btn.setAttribute("aria-describedby", describedBy);
    if (disabledReason) desc.addClass("molbio-workbench-btn-desc--reason");
  }
  if (opts.nativeTitle || !opts.showDescription) {
    const title = availability.enabled
      ? action.description ?? action.label
      : availability.reason ?? action.description ?? action.label;
    btn.setAttribute("title", title);
  }
  btn.setAttribute("aria-label", action.label);
  btn.disabled = !availability.enabled && opts.allowDisabledClicks !== true;
  if (!availability.enabled && availability.reason) {
    btn.setAttribute("aria-disabled", "true");
    btn.dataset.disabledReason = availability.reason;
    btn.classList.add("is-unavailable");
  }
  if (availability.active) btn.classList.add("is-active");
  if (availability.visible === false) btn.hidden = true;
  btn.addEventListener("click", (ev) => {
    ev.stopPropagation();
    const succeeded = executeWorkbenchAction(action, ctx);
    opts.onExecuted?.(succeeded);
  });
  return btn;
}

export const WORKFLOW_STAGE_ORDER: WorkflowStage[] = [
  "Start",
  "Annotate",
  "Run",
  "Visualize",
  "Organize and export",
];

export const WORKFLOW_DOCK_ACTIONS: WorkbenchAction[] = [
  // Start: shown only before a sequence exists. The dock call site gates this
  // section accordingly.
  {
    id: "guided-workflow",
    label: "Build a construct",
    icon: "wand-sparkles",
    description: "Open the Cloning workspace and choose a construction method.",
    stage: "Start",
    tone: "primary",
    commandId: "open-cloning-workbench",
  },
  {
    id: "create-plasmid",
    label: "Start with a sequence",
    icon: "file-plus",
    description: "Paste DNA and create a new plasmid note.",
    stage: "Start",
    commandId: "create-plasmid",
  },
  {
    id: "create-length-map",
    label: "Length-only map",
    icon: "ruler",
    description: "Start from bp length when sequence is not ready.",
    stage: "Start",
    commandId: "create-length-map",
  },
  {
    id: "create-plasmid-from-sample",
    label: "Sample plasmids",
    icon: "flask-conical",
    description: "Open a bundled example, such as pUC19 or Demo-pET28a-His-GFP, and see its map.",
    stage: "Start",
    commandId: "create-plasmid-from-sample",
  },
  {
    id: "import-sequence-into-note",
    label: "Add bases to this note",
    icon: "file-input",
    description: "Add trusted bases into the current note without creating a new plasmid note.",
    stage: "Start",
    commandId: "import-sequence-into-note",
    availability: (ctx) => {
      if (!ctx.currentFile || !ctx.currentPlasmid) return HIDDEN;
      return ctx.currentPlasmid.sequence ? HIDDEN : ALWAYS_ENABLED;
    },
  },
  {
    id: "import-genbank",
    label: "Import GenBank",
    icon: "folder-input",
    description: "Import an annotated plasmid from .gb or .gbk.",
    stage: "Start",
    commandId: "import-genbank",
  },
  {
    id: "import-fasta",
    label: "Import FASTA",
    icon: "file-down",
    description: "Import one or more sequence records.",
    stage: "Start",
    commandId: "import-fasta",
  },
  {
    id: "import-accession",
    label: "Fetch accession",
    icon: "globe",
    description: "Fetch a public NCBI accession or Addgene URL.",
    stage: "Start",
    commandId: "import-accession",
  },
  // Annotate
  {
    id: "add-feature",
    label: "Add feature",
    icon: "plus-square",
    description: "Add a named feature by coordinates.",
    stage: "Annotate",
    commandId: "add-feature",
    availability: requiresPlasmid,
  },
  {
    id: "auto-annotate",
    label: "Auto annotate",
    icon: "sparkles",
    description: "Find known promoters, tags, origins, and CDS signatures.",
    stage: "Annotate",
    commandId: "auto-annotate",
    availability: requiresSequence,
  },
  {
    id: "find-orfs",
    label: "Find ORFs",
    icon: "scan-search",
    description: "Find open reading frames and add them as features.",
    stage: "Annotate",
    commandId: "find-orfs",
    availability: requiresSequence,
  },
  {
    id: "find-feature",
    label: "Search features",
    icon: "search",
    description: "Search feature annotations across vault plasmids.",
    stage: "Annotate",
    commandId: "find-feature",
  },
  {
    id: "primer-library",
    label: "Primer library",
    icon: "test-tube-diagonal",
    description: "Browse saved primers and primer-related notes.",
    stage: "Annotate",
    commandId: "primer-library",
  },
  {
    id: "open-feature-library",
    label: "Custom feature signatures",
    icon: "book-open-check",
    description: "Manage custom auto-annotation signatures.",
    stage: "Annotate",
    commandId: "open-feature-library",
  },
  // Run: all downstream simulation actions (digest, PCR, primer design, CRISPR
  // guides, assembly, codon optimization) live in one section.
  {
    id: "simulate-digest",
    label: "Restriction digest",
    icon: "scissors-line-dashed",
    description: "Cut a source plasmid with restriction enzymes and inspect the resulting fragments.",
    stage: "Run",
    commandId: "simulate-digest",
    availability: requiresSequence,
  },
  {
    id: "simulate-pcr",
    label: "PCR",
    icon: "flask-conical",
    description: "Amplify a source region with primers and preview the resulting fragment.",
    stage: "Run",
    commandId: "simulate-pcr",
    availability: requiresSequence,
  },
  {
    id: "molecular-calculators",
    label: "Calculators",
    icon: "calculator",
    description: "Calculate DNA amounts, insert ratios, dilutions and oligo stocks.",
    stage: "Run",
    commandId: "molecular-calculators",
  },
  {
    id: "design-primers",
    label: "Design primers",
    icon: "test-tubes",
    description: "Design primer pairs for a selected target region.",
    stage: "Run",
    commandId: "design-primers",
    availability: requiresSequence,
  },
  {
    id: "design-sdm",
    label: "Mutagenesis",
    icon: "pen-square",
    description: "Design site-directed mutagenesis primers.",
    stage: "Run",
    commandId: "design-sdm",
    availability: requiresSequence,
  },
  {
    id: "find-crispr-guides",
    label: "CRISPR guides",
    icon: "crosshair",
    description: "Find Cas9/Cas13 guides and PAM/PFS sites.",
    stage: "Run",
    commandId: "find-crispr-guides",
    availability: requiresSequence,
  },
  {
    id: "linear-restriction-map",
    label: "Restriction map",
    icon: "align-left",
    description: "Inspect enzyme cut sites on a linear sequence view.",
    stage: "Run",
    commandId: "linear-restriction-map",
    availability: requiresSequence,
  },
  {
    id: "ligate-fragments",
    label: "Restriction ligation",
    icon: "git-merge",
    description: "Join restriction-cut or PCR fragments with compatible ends.",
    stage: "Run",
    commandId: "ligate-fragments",
  },
  {
    id: "gibson-assembly",
    label: "Gibson assembly",
    icon: "combine",
    description: "Join overlapping DNA fragments without restriction sites.",
    stage: "Run",
    commandId: "gibson-assembly",
  },
  // Dedicated Golden Gate / Golden Braid workbench action.
  // Type IIS one-pot cloning (sticky overhangs, one-pot cycling, enzyme-specific)
  // is distinct from Gibson (homology arms, staged, enzyme-agnostic), so it gets
  // its own button and users see Golden Gate's mental model directly.
  {
    id: "golden-gate-assembly",
    label: "Golden Gate",
    icon: "shapes",
    description: "Order parts in one pot with Type IIS overhangs (BsaI, BsmBI, MoClo).",
    stage: "Run",
    commandId: "golden-gate-assembly",
  },
  {
    id: "gateway",
    label: "Gateway BP/LR",
    icon: "route",
    description: "Move att-flanked inserts between donor and destination vectors.",
    stage: "Run",
    commandId: "gateway",
  },
  {
    id: "optimize-codons",
    label: "Codon optimize",
    icon: "repeat-2",
    description: "Rewrite a CDS for an expression host; protein stays unchanged.",
    stage: "Run",
    commandId: "optimize-codons",
    // No sequence gate: the dialog also takes a pasted CDS or any vault plasmid.
  },
  // Visualize — the full Molecular Workbench is the first-class route; the
  // unified hub keeps lineage, connections, flow, and graph views nearby.
  {
    id: "open-molecular-workbench",
    label: "Workbench",
    icon: "microscope",
    description: "Open this plasmid in the full Molecular Workbench tab.",
    stage: "Visualize",
    commandId: "open-molecular-workbench",
    availability: requiresPlasmid,
  },
  // Unified hub: bundles the Connections, Lineage, and Flow tabs behind one
  // modal so the dock button always opens the same surface. Older standalone
  // modals stay registered for the command palette; only the dock entry point
  // routes through the hub.
  {
    id: "visualize-hub",
    label: "Visualize",
    icon: "share-2",
    description: "Open lineage, connections, flow, and graph views.",
    stage: "Visualize",
    availability: requiresPlasmid,
    run: (ctx) => {
      if (executeWorkbenchCommand(ctx.app, "visualize")) return true;
      // Fallback: route through Connections Center if the hub's lazy-loaded
      // bootstrap failed to register. Keeps the dock button useful even if the hub
      // command is unavailable.
      if (executeWorkbenchCommand(ctx.app, "open-connections-center")) return true;
      notify.openFailed("Graphs and lineage");
      return false;
    },
  },
  // Organize and export. The Export sub-group renders under a thin
  // ".molbio-workflow-stage-subhead" inside the same section (see plasmid-view).
  {
    id: "compare-plasmids",
    label: "Compare plasmids",
    icon: "split",
    description: "Compare lengths, features, and sequence alignment.",
    stage: "Organize and export",
    commandId: "compare-plasmids",
  },
  {
    id: "align-sequences",
    label: "Pairwise alignment",
    icon: "git-compare",
    description: "Align two DNA sequences and inspect identity.",
    stage: "Organize and export",
    commandId: "align-sequences",
  },
  {
    id: "multi-sequence-alignment",
    label: "Multiple-sequence alignment (MSA)",
    icon: "list-tree",
    description: "Align 2+ DNA or protein sequences.",
    stage: "Organize and export",
    commandId: "multi-sequence-alignment",
  },
  {
    id: "open-msa-builder",
    label: "Build Sanger MSA…",
    icon: "audio-waveform",
    description: "Align several Sanger traces to one reference.",
    stage: "Organize and export",
    commandId: "open-msa-builder",
  },
  {
    id: "open-vault-alignment",
    label: "Open vault alignment…",
    icon: "folder-open",
    description: "Open an alignment saved in this vault.",
    stage: "Organize and export",
    commandId: "open-vault-alignment",
  },
  {
    id: "compare-msa-trees",
    label: "Compare MSA trees…",
    icon: "git-fork",
    description: "Compare the trees from two alignments.",
    stage: "Organize and export",
    commandId: "compare-msa-trees",
  },
  {
    id: "create-cloning-canvas",
    label: "Strategy canvas",
    icon: "workflow",
    description: "Generate a visual cloning plan from the active plasmid.",
    stage: "Organize and export",
    commandId: "emit-strategy-canvas",
  },
  {
    id: "batch-operations",
    label: "Batch operations",
    icon: "list-checks",
    description: "Run digest, compare, and search across many plasmids.",
    stage: "Organize and export",
    commandId: "batch-operations",
  },
  {
    id: "new-notebook-entry",
    label: "Notebook entry",
    icon: "file-plus-2",
    description: "Create a structured research notebook entry for plans, experiments, primers, or verification.",
    stage: "Organize and export",
    commandId: "new-notebook-entry",
  },
  {
    id: "design-review-packet",
    label: "Design review",
    icon: "clipboard-check",
    description: "Create a review packet for ordering, execution, and verification.",
    stage: "Organize and export",
    commandId: "design-review-packet",
  },
  {
    id: "open-notebook-index",
    label: "Notebook",
    icon: "database",
    description: "Start, search, validate, and review plasmids, proteins, reports, provenance, tags, and metadata.",
    stage: "Organize and export",
    commandId: "open-notebook-index",
  },
  {
    id: "open-inventory", label: "Inventory", icon: "archive",
    description: "Find and register stocks.", stage: "Organize and export", commandId: "open-inventory",
  },
  {
    id: "open-freezer-map", label: "Freezer map", icon: "grid",
    description: "Find stocks by box and well.", stage: "Visualize", commandId: "open-freezer-map",
  },
  {
    id: "open-plate-map", label: "Plate map", icon: "table",
    description: "Open a plate layout.", stage: "Visualize", commandId: "open-plate-map",
  },
  {
    id: "open-library",
    label: "Plasmid library",
    icon: "library-big",
    description: "Browse plasmids in the vault.",
    stage: "Organize and export",
    commandId: "open-library",
  },
  {
    id: "import-ab1",
    label: "Sanger trace",
    icon: "scan-line",
    description: "Import an AB1 trace file for verification.",
    stage: "Organize and export",
    commandId: "import-ab1",
  },
  {
    id: "sync-plasmid-metadata",
    label: "Sync metadata",
    icon: "database-zap",
    description: "Write current frontmatter fields for Dataview and Bases.",
    stage: "Organize and export",
    commandId: "sync-plasmid-metadata",
  },
  {
    id: "open-module-manager",
    label: "Modules",
    icon: "blocks",
    description: "Configure trusted local modules, MSA backends, and agent-discoverable analysis tools.",
    stage: "Organize and export",
    commandId: "open-module-manager",
    // Module setup is a core workflow, available even when advanced palette
    // commands are hidden.
  },
  {
    id: "open-agent-terminal",
    label: "Agent terminal",
    icon: "terminal",
    description: "Open the in-app runner with active plasmid, bridge, MCP, and module context.",
    stage: "Organize and export",
    commandId: "open-agent-terminal",
  },
  // Export sub-group. Rendered under a ".molbio-workflow-stage-subhead"
  // by the dock so the export actions stay visually distinct without
  // splitting them into their own section.
  {
    id: "excalidraw-export-active-note",
    label: "Excalidraw scene",
    icon: "image-down",
    description: "Export the active plasmid as an Excalidraw scene.",
    stage: "Organize and export",
    commandId: "excalidraw-export-active-note",
    availability: requiresPlasmid,
  },
  {
    id: "export-genbank",
    label: "Export GenBank",
    icon: "download",
    description: "Export the active plasmid as GenBank.",
    stage: "Organize and export",
    commandId: "export-genbank",
    availability: requiresPlasmid,
  },
  {
    id: "export-fasta",
    label: "Export FASTA",
    icon: "dna",
    description: "Export the active plasmid sequence as FASTA.",
    stage: "Organize and export",
    commandId: "export-fasta",
    availability: requiresSequence,
  },
  {
    id: "export-map-png",
    label: "Export PNG",
    icon: "image-down",
    description: "Export the circular map as PNG.",
    stage: "Organize and export",
    commandId: "export-map-png",
    availability: requiresPlasmid,
  },
  {
    id: "export-map-svg",
    label: "Export SVG",
    icon: "image",
    description: "Export the circular map as SVG.",
    stage: "Organize and export",
    commandId: "export-map-svg",
    availability: requiresPlasmid,
  },
  {
    id: "export-feature-table-csv",
    label: "Export feature CSV",
    icon: "table",
    description: "Export the feature table as CSV.",
    stage: "Organize and export",
    commandId: "export-feature-table-csv",
    availability: requiresPlasmid,
  },
];

// IDs of the export sub-group inside "Organize and export". The dock
// renderer inserts a thin subhead before the first of these so the
// export buttons read as a sub-section without breaking up the grid.
export const EXPORT_SUBGROUP_ACTION_IDS: ReadonlySet<WorkbenchActionId> = new Set<WorkbenchActionId>([
  "excalidraw-export-active-note",
  "export-genbank",
  "export-fasta",
  "export-map-png",
  "export-map-svg",
  "export-feature-table-csv",
]);

export function getWorkflowActionsForStage(stage: WorkflowStage): WorkbenchAction[] {
  return WORKFLOW_DOCK_ACTIONS.filter((action) => action.stage === stage);
}

export const FEATURE_INSPECTOR_ACTIONS: WorkbenchAction[] = [
  {
    id: "feature-find-sequence",
    label: "Find in sequence",
    icon: "align-left",
    description: "Reveal this feature in the linear sequence view.",
    availability: requiresFeatureWithSequence,
  },
  {
    id: "feature-create-primer",
    label: "+ Primer",
    icon: "test-tube-diagonal",
    description: "Create a primer from the selected feature sequence.",
    availability: requiresFeatureWithSequence,
  },
  {
    id: "feature-copy-sequence",
    label: "Copy seq",
    icon: "copy",
    description: "Copy the selected feature sequence.",
    availability: requiresFeatureWithSequence,
  },
  {
    id: "feature-translate",
    label: "Translate",
    icon: "languages",
    description: "Translate the selected feature as a CDS.",
    availability: requiresFeatureWithSequence,
  },
  {
    id: "feature-create-rc-note",
    label: "RC note",
    icon: "copy-plus",
    description: "Create a reverse-complement note from the selected feature.",
    availability: requiresFeatureWithSequence,
  },
  {
    id: "feature-structure",
    label: "Structure",
    icon: "atom",
    description: "Look up protein structure for the selected feature.",
    availability: requiresFeatureCds,
  },
  {
    id: "feature-zoom-map",
    label: "Zoom map",
    icon: "locate-fixed",
    description: "Center and zoom the circular map on this feature.",
    availability: requiresCircularFeature,
  },
  {
    id: "feature-edit",
    label: "Edit",
    icon: "pencil",
    description: "Edit the selected feature.",
    tone: "primary",
    availability: requiresFeature,
  },
  {
    id: "feature-duplicate",
    label: "Duplicate",
    icon: "copy-plus",
    description: "Duplicate the selected feature.",
    availability: requiresFeature,
  },
  {
    id: "feature-delete",
    label: "Delete feature",
    icon: "trash-2",
    description: "Delete the selected feature.",
    tone: "danger",
    availability: requiresFeature,
  },
];

export const SEQUENCE_SELECTION_ACTIONS: WorkbenchAction[] = SEQUENCE_SELECTION_ACTION_DESCRIPTORS.map((action) => ({ ...action }));

export const WELCOME_ACTIONS: WorkbenchAction[] = [
  {
    id: "welcome-create-sample",
    label: "Create sample plasmid",
    icon: "flask-conical",
    description: "Create pUC19 plus vector, protein, primer, project, alignment, and report samples.",
    tone: "primary",
  },
  {
    id: "welcome-create-new",
    label: "Start with a sequence",
    icon: "file-plus",
    description: "Paste sequence, create a length-only map, import, or open the library.",
  },
  {
    id: "welcome-import",
    label: "Import a file",
    icon: "folder-input",
    description: "Open the sequence hub and choose FASTA, GenBank, or accession.",
  },
  {
    id: "welcome-command-palette",
    label: "Browse commands",
    icon: "search",
    description: "Open the command palette and jump into any MolBio action.",
  },
];

/**
 * Resolve a feature handoff target to the live `Feature` it refers to.
 *
 * Identity model (`id` is authoritative):
 *   • If the target carries an `id`, identity is decided by that id alone:
 *     return the id-bearing feature with the same id, or `null` (a clean miss).
 *     The coordinate tuple is not a fallback in this case: a coordinate
 *     collision on a different feature (or a stale/deleted id) must not win
 *     over the explicit id and highlight the wrong arc across a map↔sequence
 *     handoff. A clean miss is always safer than a wrong-feature match.
 *   • If the target has no `id`, fall back to one exact 5-field tuple
 *     (name + start + end + strand + type), including rows with stored IDs.
 *     A stale or ambiguous tuple misses cleanly.
 */
export function matchFeatureByIdentity(
  features: Feature[],
  target: Pick<Feature, "id" | "name" | "start" | "end" | "strand" | "type"> | null | undefined,
): Feature | null {
  if (!target) return null;
  const candidates = target.id ? features.filter((feature) => feature.id === target.id) : features;
  if (target.id && candidates.length === 1) return candidates[0];
  const matches = candidates.filter((feature) =>
    feature.name === target.name
    && feature.start === target.start
    && feature.end === target.end
    && feature.strand === target.strand
    && feature.type === target.type,
  );
  return matches.length === 1 ? matches[0] : null;
}
