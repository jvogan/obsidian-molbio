/**
 * add-feature-modal.ts — Modal dialog for adding OR editing a feature in the
 * currently-active plasmid block.
 *
 * The export is `FeatureModal` with a `mode: "add" | "edit"` controlled by
 * whether the caller passes an `editing` option. (The file name is kept as
 * `add-feature-modal.ts` so we don't churn imports, but the class is now
 * general-purpose.)
 *
 * Form fields: name, start, end, strand, type. Cmd/Ctrl+Enter to submit,
 * name field auto-focuses on open. Validation: coords must be integers in
 * [1..plasmidLength]. Save path uses `app.vault.process()` for atomic
 * read-modify-write against the ` ```plasmid ` block, delegating the actual
 * string edits to the helpers in `src/plasmid/feature-yaml.ts`.
 */

import { App, TFile } from "obsidian";
import { notify } from "../util/notify";
import { MolBioModal } from "./molbio-modal";
import type { Feature, FeatureShape, Topology } from "../plasmid/types";
import {
  extractPlasmidBlockBody,
  insertFeatureLine,
  serializeFeatureLine,
  type FeatureScalarPatch,
} from "../plasmid/feature-yaml";
import { featureMatchesForMutation, replaceFeatureLineForMutation, resolveFeatureForMutation } from "../plasmid/feature-mutation";
import { parsePlasmidBlock } from "../plasmid/parse";
import { createMolBioId } from "../plasmid/identity";
import { refreshGeneratedFeatureCount } from "./dataview-sync";
import {
  renderFeatureWorkbenchForm,
  type FeatureWorkbenchFormState,
  type FeatureWorkbenchFormHandle,
} from "./feature-workbench-form";
import { createActionButton, setInlineStatus } from "./ui-utils";
import { afterFirstPaint } from "./modal-utils";
import { resolveDuplicateName } from "../util/feature-dups";

// Re-export so any external caller that was importing from the modal file
// (back when the helpers lived here) keeps working without churn.
export {
  insertFeatureLine,
  replaceFeatureLine,
  removeFeatureLine,
  locatePlasmidBlock,
} from "../plasmid/feature-yaml";

type Strand = "+" | "-" | "0";
let featureModalId = 0;

/**
 * Shape passed to the `onSaved` callback so callers (the panel view, the
 * command palette action) can log an activity entry that describes exactly
 * what changed — add vs. edit, name, coords, strand, type. Keeps the modal
 * decoupled from the activity log itself while still giving callers what
 * they need to write a structured history row.
 */
export interface FeatureSaveResult {
  mode: "add" | "edit";
  name: string;
  start: number;
  end: number;
  /** Raw strand glyph used in YAML: "+" | "-" | "0". */
  strand: "+" | "-" | "0";
  type: string;
  /** Optional explicit color override (any valid CSS color string). */
  colorOverride?: string;
  /** Optional explicit feature glyph override. */
  shape?: FeatureShape;
  /**
   * The previous feature in edit mode — absent in add mode. Callers that
   * want a "renamed X → Y" style log entry can diff this against the new
   * fields above.
   */
  previous?: Feature;
  /** Stored ID when the saved annotation carries one. */
  featureId?: string;
  /** Parsed index resolved inside the atomic write for an in-place edit. */
  yamlIndex?: number;
  /** Plasmid block body immediately before this modal's atomic mutation. */
  undoSnapshot: string;
  /** Plasmid block body produced by the same atomic mutation. */
  undoExpectedSnapshot: string;
}

export type FeatureModalCoordinateField = "start" | "end";

export type FeatureModalCoordinateResolution =
  | { ok: true; start: number; end: number }
  | { ok: false; field: FeatureModalCoordinateField; message: string };

export function resolveFeatureModalCoordinates(
  rawStart: string,
  rawEnd: string,
  plasmidLength: number,
  topology: Topology,
): FeatureModalCoordinateResolution {
  const start = Number(rawStart);
  const end = Number(rawEnd);
  if (!Number.isInteger(start) || start < 1 || start > plasmidLength) {
    return {
      ok: false,
      field: "start",
      message: `Start must be an integer in [1..${plasmidLength}].`,
    };
  }

  if (!Number.isInteger(end) || end < 1) {
    return {
      ok: false,
      field: "end",
      message: topology === "circular"
        ? "End must be a positive integer."
        : `End must be an integer in [1..${plasmidLength}].`,
    };
  }

  if (topology === "circular" && end > start + plasmidLength - 1) {
    return { ok: false, field: "end", message: `End must be ${(start + plasmidLength - 1).toLocaleString("en-US")} or less.` };
  }

  let resolvedEnd = end;
  if (end > plasmidLength) {
    if (topology === "circular") {
      resolvedEnd = ((end - 1) % plasmidLength) + 1;
    } else {
      return {
        ok: false,
        field: "end",
        message: `End must be an integer in [1..${plasmidLength}].`,
      };
    }
  }

  if (topology === "linear" && resolvedEnd < start) {
    return {
      ok: false,
      field: "end",
      message: "On linear plasmids, end must be \u2265 start.",
    };
  }

  return { ok: true, start, end: resolvedEnd };
}

export interface FeatureModalOptions {
  app: App;
  file: TFile;
  plasmidLength: number;
  /** Plasmid topology — used to enforce end >= start on linear plasmids. */
  topology?: Topology;
  /** Called after a successful save so the caller can refresh its view. */
  onSaved?: (result: FeatureSaveResult) => void;
  /**
   * Edit mode: if provided, the modal pre-fills the form with this feature
   * and, on save, re-resolves the live feature before replacing its YAML row.
   */
  editing?: {
    yamlIndex: number;
    feature: Feature;
  };
  /** Pre-fill start position (used by draw mode). */
  defaultStart?: number;
  /** Pre-fill end position (used by draw mode). */
  defaultEnd?: number;
  /** Direction of the selection on the source plasmid. */
  defaultStrand?: Strand;
  /** A selection projected from another note must still refer to the reviewed source at save time. */
  reviewedSource?: { path: string; validate: (source: string) => void };
}

export type FeatureSaveValidationField = "name" | FeatureModalCoordinateField;

export class FeatureSaveValidationError extends Error {
  constructor(
    readonly field: FeatureSaveValidationField,
    message: string,
  ) {
    super(message);
    this.name = "FeatureSaveValidationError";
  }
}

export interface FeatureWorkbenchSaveOptions {
  app: App;
  file: TFile;
  plasmidLength: number;
  topology?: Topology;
  draft: FeatureWorkbenchFormState;
  reviewedSource?: FeatureModalOptions["reviewedSource"];
  canCommit?: () => boolean;
  /** Recheck the initiating view before beginning the authorized vault write. */
  canStartCommit?: () => boolean;
  editing?: {
    yamlIndex: number;
    feature: Feature;
  };
}

export type FeatureWorkbenchSaveOutcome =
  | { status: "saved"; result: FeatureSaveResult }
  /** `unchanged`: an edit saved with every field as it was; nothing was written. */
  | { status: "cancelled"; unchanged?: boolean };

/**
 * Canonical Add/Edit Feature transaction shared by the standalone modal and
 * Molecular Workbench's inline Properties editor. Keeping validation,
 * duplicate-name resolution, identity-aware replacement, serialization, and
 * before/after undo snapshots here prevents the inline path from drifting into
 * a second, less-safe mutation implementation.
 */
export async function saveFeatureWorkbenchMutation(
  opts: FeatureWorkbenchSaveOptions,
): Promise<FeatureWorkbenchSaveOutcome> {
  const topology = opts.topology ?? "circular";
  const name = opts.draft.name.trim();
  if (!name) {
    throw new FeatureSaveValidationError("name", "Feature name is required.");
  }

  const coords = resolveFeatureModalCoordinates(
    opts.draft.start,
    opts.draft.end,
    opts.plasmidLength,
    topology,
  );
  if (!coords.ok) {
    throw new FeatureSaveValidationError(coords.field, coords.message);
  }
  const { start, end } = coords;
  const previousFeature = opts.editing?.feature ?? null;
  // Saving an edit that changes nothing must not rewrite the note, log
  // "Updated feature", or add an activity event.
  if (previousFeature && featureDraftMatches(previousFeature, { ...opts.draft, name }, start, end)) {
    return { status: "cancelled", unchanged: true };
  }
  const resolvedName = await resolveFeatureSaveDuplicateName({
    app: opts.app,
    file: opts.file,
    name,
    start,
    end,
    previousFeature,
    canCommit: opts.canCommit,
  });
  if (resolvedName === null || opts.canCommit?.() === false || opts.canStartCommit?.() === false) return { status: "cancelled" };

  const fields = {
    name: resolvedName,
    start,
    end,
    strand: opts.draft.strand === "+" ? 1 : opts.draft.strand === "-" ? -1 : 0,
    type: opts.draft.type,
    color: opts.draft.colorOverride,
    shape: opts.draft.shape === "auto" ? undefined : opts.draft.shape,
  } satisfies FeatureScalarPatch;
  const patch: FeatureScalarPatch = previousFeature
    ? Object.fromEntries(Object.entries(fields).filter(([key, value]) =>
      value !== (key === "shape" && previousFeature.shape === "auto" ? undefined : previousFeature[key as keyof Feature])))
    : fields;

  let savedYamlIndex: number | undefined;
  const savedFeatureId = opts.editing ? previousFeature?.id : createMolBioId("mbf");
  let undoSnapshot: string | null = null;
  let undoExpectedSnapshot: string | null = null;
  const cancelled = new Error("Feature save cancelled");
  const committed = await opts.app.vault.process(opts.file, (source) => {
    if (opts.canCommit?.() === false) throw cancelled;
    if (opts.reviewedSource) {
      if (opts.file.path !== opts.reviewedSource.path) throw new Error("The source note moved. Review the selection again.");
      opts.reviewedSource.validate(source);
    }
    undoSnapshot = extractPlasmidBlockBody(source);
    let nextSource: string;
    if (opts.editing) {
      const target = {
        filePath: opts.file.path,
        fallbackYamlIndex: opts.editing.yamlIndex,
        expectedFeature: previousFeature,
        expectedFeatureId: previousFeature?.id,
      };
      savedYamlIndex = resolveFeatureForMutation(source, target).yamlIndex;
      nextSource = replaceFeatureLineForMutation(source, { ...target, fields: patch });
    } else {
      nextSource = insertFeatureLine(source, serializeFeatureLine({ id: savedFeatureId, ...fields, strand: opts.draft.strand }));
    }
    undoExpectedSnapshot = extractPlasmidBlockBody(nextSource);
    return opts.editing ? nextSource : refreshGeneratedFeatureCount(nextSource);
  }).then(
    () => true,
    (error) => {
      if (error === cancelled) return false;
      throw error;
    },
  );
  if (!committed) return { status: "cancelled" };
  if (undoSnapshot === null || undoExpectedSnapshot === null) {
    throw new Error("Feature save completed without an atomic undo snapshot.");
  }

  return {
    status: "saved",
    result: {
      mode: opts.editing ? "edit" : "add",
      name: resolvedName,
      start,
      end,
      strand: opts.draft.strand,
      type: opts.draft.type,
      colorOverride: opts.draft.colorOverride,
      shape: opts.draft.shape === "auto" ? undefined : opts.draft.shape,
      previous: previousFeature ?? undefined,
      featureId: savedFeatureId,
      yamlIndex: savedYamlIndex,
      undoSnapshot,
      undoExpectedSnapshot,
    },
  };
}

function featureDraftMatches(
  feature: Feature,
  draft: FeatureWorkbenchFormState,
  start: number,
  end: number,
): boolean {
  const strand = draft.strand === "+" ? 1 : draft.strand === "-" ? -1 : 0;
  const shape = (value: string | undefined) => (value && value !== "auto" ? value : undefined);
  return feature.name === draft.name
    && feature.start === start
    && feature.end === end
    && feature.strand === strand
    && feature.type === draft.type
    && (feature.color || undefined) === (draft.colorOverride || undefined)
    && shape(feature.shape) === shape(draft.shape);
}

async function resolveFeatureSaveDuplicateName(args: {
  app: App;
  file: TFile;
  name: string;
  start: number;
  end: number;
  previousFeature: Feature | null;
  canCommit?: () => boolean;
}): Promise<string | null> {
  let siblings: Feature[];
  try {
    const source = await args.app.vault.read(args.file);
    const body = extractPlasmidBlockBody(source);
    const parsed = parsePlasmidBlock(body);
    if (!parsed.ok) return args.name;
    siblings = parsed.plasmid.features;
  } catch {
    // The atomic process below owns the authoritative write error. A failed
    // advisory duplicate read should not mask that clearer failure.
    return args.name;
  }
  if (args.canCommit?.() === false) return null;

  const previous = args.previousFeature;
  const matchingIndices = siblings.flatMap((feature, index) =>
    previous && feature.id === previous.id && featureMatchesForMutation(feature, previous) ? [index] : [],
  );
  const editingIndex = matchingIndices.length === 1 ? matchingIndices[0] : null;
  const relevantSiblings = siblings.filter((feature, index) =>
    index !== editingIndex && (feature.start !== args.start || feature.end !== args.end),
  );
  const resolution = await resolveDuplicateName(args.app, args.name, relevantSiblings, {
    contextLabel: "this plasmid",
    allowUseExisting: false,
    allowReplace: false,
  });

  if (resolution.action === "cancel" || args.canCommit?.() === false) return null;
  if (resolution.action === "rename") {
    if (resolution.newName !== args.name.trim()) {
      notify.warn(`Renamed to "${resolution.newName}" to avoid a duplicate of "${args.name}".`);
    }
    return resolution.newName;
  }
  return null;
}

export class FeatureModal extends MolBioModal {
  private readonly target: TFile;
  private readonly plasmidLength: number;
  private readonly topology: Topology;
  private readonly onSaved?: (result: FeatureSaveResult) => void;
  private readonly reviewedSource?: FeatureModalOptions["reviewedSource"];
  private readonly mode: "add" | "edit";
  private readonly editingYamlIndex: number | null;
  private readonly previousFeature: Feature | null;

  // Form state
  private name = "";
  private start = "";
  private end = "";
  private strand: Strand = "+";
  private type = "CDS";
  private shape: FeatureShape = "auto";
  private colorOverride: string | undefined;
  private formHandle: FeatureWorkbenchFormHandle | null = null;
  private statusEl: HTMLElement | null = null;
  private readonly statusId = `molbio-feature-workbench-status-${++featureModalId}`;
  private saveBtn: HTMLButtonElement | null = null;
  private isSaving = false;

  constructor(opts: FeatureModalOptions) {
    super(opts.app, {
      title: opts.editing ? "Edit feature" : "Add feature",
      size: "md",
    });
    this.target = opts.file;
    this.plasmidLength = opts.plasmidLength;
    this.topology = opts.topology ?? "circular";
    this.onSaved = opts.onSaved;
    this.reviewedSource = opts.reviewedSource;

    if (opts.editing) {
      this.mode = "edit";
      this.editingYamlIndex = opts.editing.yamlIndex;
      this.previousFeature = opts.editing.feature;
      const f = opts.editing.feature;
      this.name = f.name;
      this.start = String(f.start);
      this.end = String(f.end);
      this.strand = f.strand === -1 ? "-" : f.strand === 0 ? "0" : "+";
      this.type = f.type;
      this.shape = f.shape ?? "auto";
      this.colorOverride = f.color;
    } else {
      this.mode = "add";
      this.strand = opts.defaultStrand ?? "+";
      this.editingYamlIndex = null;
      this.previousFeature = null;
    }

    if (opts.defaultStart != null) this.start = String(opts.defaultStart);
    if (opts.defaultEnd != null) this.end = String(opts.defaultEnd);
  }

  onOpen(): void {
    super.onOpen();
    this.isSaving = false;
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("molbio-add-feature-modal");

    const hintText =
      this.mode === "edit"
        ? `Editing "${this.name}" in ${this.target.basename}.`
        : `Add a new feature to ${this.reviewedSource?.path ?? this.target.basename} (${this.plasmidLength.toLocaleString()} bp plasmid).`;
    const state: FeatureWorkbenchFormState = {
      name: this.name,
      start: this.start,
      end: this.end,
      strand: this.strand,
      type: this.type,
      shape: this.shape,
      colorOverride: this.colorOverride,
    };
    const form = renderFeatureWorkbenchForm(contentEl, state, {
      quietDescriptions: true,
      plasmidLength: this.plasmidLength,
      hint: hintText,
      titleIdPrefix: "molbio-feature",
      allowCircularWrapEnd: this.topology === "circular",
    });
    this.formHandle = form;
    const syncState = () => {
      state.name = form.nameInput.value;
      state.start = form.startInput.value;
      state.end = form.endInput.value;
      this.name = state.name;
      this.start = state.start;
      this.end = state.end;
      this.strand = state.strand;
      this.type = state.type;
      this.shape = state.shape ?? "auto";
      this.colorOverride = state.colorOverride;
    };

    const saveLabel = this.mode === "edit" ? "Save changes" : "Add feature";
    const footer = contentEl.createDiv({ cls: "molbio-feature-workbench-footer" });
    const cancelBtn = footer.createEl("button", { text: "Cancel", attr: { type: "button" } });
    cancelBtn.addEventListener("click", () => this.close());
    // Item 2: route through createActionButton so the
    // primary save button picks up the shared `molbio-action-btn` tokens.
    const saveBtn = createActionButton(footer, {
      text: saveLabel,
      cta: true,
      onClick: () => {
        syncState();
        void this.handleSave();
      },
    });
    saveBtn.type = "button";
    this.saveBtn = saveBtn;
    this.statusEl = contentEl.createDiv({ cls: "molbio-feature-workbench-status" });
    this.statusEl.id = this.statusId;
    setInlineStatus(this.statusEl, "Press Enter to save from text fields, or Cmd/Ctrl+Enter from anywhere in the modal.");

    // Auto-focus the name field for keyboard-only users. Delay a tick so
    // Obsidian's modal open animation doesn't steal focus back.
    const isCoarsePointer = typeof window !== "undefined"
      && window.matchMedia?.("(pointer: coarse)")?.matches;
    const isPhone = typeof document !== "undefined"
      && (document.body as HTMLElement & { hasClass?: (cls: string) => boolean })?.hasClass?.("is-phone");
    if (!isCoarsePointer && !isPhone) {
      this.focusInitialControl(form.nameInput, { selectText: this.mode === "edit" });
    }

    // Cmd/Ctrl+Enter = quick submit from any field.
    this.scope.register(["Mod"], "Enter", () => {
      syncState();
      void this.handleSave();
      return false;
    });

    const submitOnPlainEnter = (ev: KeyboardEvent) => {
      if (ev.key !== "Enter" || ev.metaKey || ev.ctrlKey || ev.altKey || ev.shiftKey || ev.isComposing) return;
      const target = ev.target as HTMLElement | null;
      const tag = target?.tagName.toLowerCase();
      if (tag === "textarea" || tag === "select" || tag === "button") return;
      if (target instanceof HTMLInputElement && !["", "text", "number", "search"].includes(target.type)) return;
      if (!(target instanceof HTMLInputElement)) return;
      ev.preventDefault();
      ev.stopPropagation();
      syncState();
      void this.handleSave();
    };
    contentEl.addEventListener("keydown", submitOnPlainEnter, { capture: true });
    form.nameInput.addEventListener("keydown", submitOnPlainEnter);
    form.startInput.addEventListener("keydown", submitOnPlainEnter);
    form.endInput.addEventListener("keydown", submitOnPlainEnter);
  }

  onClose(): void {
    this.contentEl.empty();
    super.onClose();
  }

  private async handleSave(): Promise<void> {
    const session = this.captureModalSession();
    const isCurrent = () => this.isModalSessionCurrent(session);
    if (this.isSaving || !isCurrent()) return;
    this.clearInvalidFields();
    this.clearValidationError();
    this.isSaving = true;
    if (this.saveBtn) this.saveBtn.disabled = true;

    try {
      await afterFirstPaint();
      if (!isCurrent()) return;
      const outcome = await saveFeatureWorkbenchMutation({
        app: this.app,
        file: this.target,
        reviewedSource: this.reviewedSource,
        plasmidLength: this.plasmidLength,
        topology: this.topology,
        draft: {
          name: this.name,
          start: this.start,
          end: this.end,
          strand: this.strand,
          type: this.type,
          shape: this.shape,
          colorOverride: this.colorOverride,
        },
        editing: this.mode === "edit" && this.editingYamlIndex !== null && this.previousFeature
          ? {
              yamlIndex: this.editingYamlIndex,
              feature: this.previousFeature,
            }
          : undefined,
        canCommit: isCurrent,
      });
      if (outcome.status === "cancelled" && !isCurrent()) return;
      if (outcome.status === "cancelled" && outcome.unchanged) {
        // Nothing changed: close quietly, as a Save of an untouched form.
        this.close();
        return;
      }
      if (outcome.status === "cancelled") {
        setInlineStatus(this.statusEl, "Save cancelled. No feature was changed.");
        return;
      }
      const result = outcome.result;
      notify.ok(
        result.mode === "edit"
          ? `Updated feature "${result.name}"`
          : `Added feature "${result.name}"`,
      );
      this.onSaved?.(result);
      if (isCurrent()) this.close();
    } catch (err) {
      if (!isCurrent()) return;
      if (err instanceof FeatureSaveValidationError) {
        const input = err.field === "name"
          ? this.formHandle?.nameInput
          : err.field === "start"
            ? this.formHandle?.startInput
            : this.formHandle?.endInput;
        this.showValidationError(err.message, input);
      } else {
        notify.error(`${this.mode === "edit" ? "Update" : "Add"} feature`, err);
      }
    } finally {
      if (isCurrent()) {
        this.isSaving = false;
        if (this.saveBtn) this.saveBtn.disabled = false;
      }
    }
  }

  private showValidationError(message: string, input?: HTMLInputElement): void {
    setInlineStatus(this.statusEl, message, { error: true });
    this.formHandle?.markBadCoordinates();
    input?.setAttribute("aria-invalid", "true");
    input?.setAttribute("aria-describedby", this.statusId);
    input?.focus();
    input?.select?.();
    notify.warn(message);
  }

  private clearValidationError(): void {
    setInlineStatus(this.statusEl, "Saving feature\u2026");
    this.clearInvalidFields();
  }

  private clearInvalidFields(): void {
    this.formHandle?.nameInput.removeAttribute("aria-invalid");
    this.formHandle?.startInput.removeAttribute("aria-invalid");
    this.formHandle?.endInput.removeAttribute("aria-invalid");
    this.formHandle?.nameInput.removeAttribute("aria-describedby");
    this.formHandle?.startInput.removeAttribute("aria-describedby");
    this.formHandle?.endInput.removeAttribute("aria-describedby");
  }
}

// Back-compat alias for any external callers still importing the old name.
// Internal callers (main.ts, plasmid-view.ts) import FeatureModal directly.
export { FeatureModal as AddFeatureModal };
