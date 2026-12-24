/**
 * create-feature-modal.ts — Modal to create a new feature from an active
 * linear sequence selection.
 *
 * Start and end are pre-filled from the caller's selection. The user provides
 * a name (required), strand, type, and optional color override, then clicks
 * "Create" to append a new feature line to the plasmid YAML block via
 * `insertFeatureLine` + `serializeFeatureLine` (the same helpers used by the
 * add-feature-modal / drag-resize paths).
 *
 * Registered via eager import in linear-sequence-view.ts — no lazy chunk
 * needed since linear-sequence-view.ts is already in the main bundle.
 */

import { App, TFile } from "obsidian";
import { notify } from "../util/notify";
import { logActivity } from "./activity-log";
import { MolBioModal } from "./molbio-modal";
import type { Feature, FeatureShape, Plasmid } from "../plasmid/types";
import { extractPlasmidBlockBody, insertFeatureLine, serializeFeatureLine } from "../plasmid/feature-yaml";
import { parsePlasmidBlock } from "../plasmid/parse";
import { featureEditActivityDetail, replaceFeatureLineForMutation } from "../plasmid/feature-mutation";
import { createMolBioId } from "../plasmid/identity";
import { refreshGeneratedFeatureCount } from "./dataview-sync";
import type { FeatureUndoStack } from "../undo-stack";
import {
  renderFeatureWorkbenchForm,
  type FeatureWorkbenchFormState,
  type FeatureWorkbenchFormHandle,
} from "./feature-workbench-form";
import { createActionButton, setInlineStatus } from "./ui-utils";
import { resolveDuplicateName } from "../util/feature-dups";

type Strand = "+" | "-" | "0";
let createFeatureModalId = 0;

// ────────────────────────────────────────────────────────────────────────────
// Public API
// ────────────────────────────────────────────────────────────────────────────

export interface CreateFeatureFromSelectionModalArgs {
  app: App;
  file: TFile;
  plasmid: Plasmid;
  /** 1-based absolute start position. */
  defaultStart: number;
  /** 1-based absolute end position. */
  defaultEnd: number;
  defaultStrand?: 1 | -1 | 0;
  /**
   * When provided, the modal operates in edit mode: pre-fills all fields from
   * the existing feature and saves with replaceFeatureLine instead of insert.
   */
  existingFeature?: { yamlIndex: number; feature: Feature };
  onSaved?: (feature: Feature) => void;
  /**
   * When provided, a snapshot of the plasmid block body is pushed onto this
   * stack before each save so Ctrl+Z can undo the change.
   */
  undoStack?: FeatureUndoStack;
}

export class CreateFeatureFromSelectionModal extends MolBioModal {
  private readonly args: CreateFeatureFromSelectionModalArgs;

  // Form state
  private name = "";
  private start: string;
  private end: string;
  private strand: Strand;
  private type = "CDS";
  private shape: FeatureShape = "auto";
  private color: string | undefined;
  private formHandle: FeatureWorkbenchFormHandle | null = null;
  private statusEl: HTMLElement | null = null;
  private readonly statusId = `molbio-selection-feature-status-${++createFeatureModalId}`;
  private saveBtn: HTMLButtonElement | null = null;
  private isSaving = false;

  constructor(args: CreateFeatureFromSelectionModalArgs) {
    super(args.app, {
      title: args.existingFeature ? "Edit feature" : "Create feature from selection",
    });
    this.args = args;

    if (args.existingFeature) {
      // Edit mode: pre-fill all fields from the existing feature.
      const ef = args.existingFeature.feature;
      this.name = ef.name;
      this.start = String(ef.start);
      this.end = String(ef.end);
      this.type = ef.type;
      this.shape = ef.shape ?? "auto";
      this.color = ef.color;
      this.strand = ef.strand === -1 ? "-" : ef.strand === 0 ? "0" : "+";
    } else {
      this.start = String(args.defaultStart);
      this.end = String(args.defaultEnd);
      // Convert numeric strand to glyph.
      if (args.defaultStrand === -1) {
        this.strand = "-";
      } else if (args.defaultStrand === 0) {
        this.strand = "0";
      } else {
        this.strand = "+";
      }
    }
  }

  onOpen(): void {
    super.onOpen();
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("molbio-create-feature-modal");

    const { plasmid } = this.args;

    const state: FeatureWorkbenchFormState = {
      name: this.name,
      start: this.start,
      end: this.end,
      strand: this.strand,
      type: this.type,
      shape: this.shape,
      colorOverride: this.color,
    };
    const form = renderFeatureWorkbenchForm(contentEl, state, {
      plasmidLength: plasmid.length,
      hint: `Feature in ${this.args.file.basename} (${plasmid.length.toLocaleString()} bp).`,
      titleIdPrefix: "molbio-selection-feature",
      allowCircularWrapEnd: plasmid.topology === "circular",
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
      this.color = state.colorOverride;
    };

    const footer = contentEl.createDiv({ cls: "molbio-feature-workbench-footer" });
    const cancelBtn = footer.createEl("button", { text: "Cancel", attr: { type: "button" } });
    cancelBtn.addEventListener("click", () => this.close());
    // Route through createActionButton so the
    // create/save CTA picks up the shared `molbio-action-btn` tokens.
    const saveBtn = createActionButton(footer, {
      text: this.args.existingFeature ? "Save" : "Create",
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

    // Auto-focus name input after the modal animation settles.
    const isCoarsePointer = typeof window !== "undefined"
      && window.matchMedia?.("(pointer: coarse)")?.matches;
    const isPhone = typeof document !== "undefined"
      && (document.body as HTMLElement & { hasClass?: (cls: string) => boolean })?.hasClass?.("is-phone");
    if (!isCoarsePointer && !isPhone) {
      this.focusInitialControl(form.nameInput);
    }

    // Cmd/Ctrl+Enter = quick submit.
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
      if (!(target instanceof HTMLInputElement)) return;
      if (!["", "text", "number", "search"].includes(target.type)) return;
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
    if (this.isSaving) return;
    this.clearInvalidFields();
    const name = this.name.trim();
    if (!name) {
      this.showValidationError("Feature name is required.", this.formHandle?.nameInput);
      return;
    }

    const { plasmid } = this.args;
    const start = Number(this.start);
    const end = Number(this.end);

    if (!Number.isInteger(start) || start < 1 || start > plasmid.length) {
      this.showValidationError(`Start must be an integer in [1..${plasmid.length}].`, this.formHandle?.startInput);
      return;
    }
    const isCircular = plasmid.topology === "circular";
    // For circular plasmids allow end > plasmid.length (origin-wrapping).
    // Clamp by wrapping: end = end - plasmid.length.
    let resolvedEnd = end;
    if (!Number.isInteger(end) || end < 1) {
      this.showValidationError("End must be a positive integer.", this.formHandle?.endInput);
      return;
    }
    if (isCircular && end > start + plasmid.length - 1) {
      this.showValidationError(`End must be ${(start + plasmid.length - 1).toLocaleString("en-US")} or less.`, this.formHandle?.endInput);
      return;
    }
    if (end > plasmid.length) {
      if (isCircular) {
        resolvedEnd = ((end - 1) % plasmid.length) + 1;
      } else {
        this.showValidationError(`End must be an integer in [1..${plasmid.length}].`, this.formHandle?.endInput);
        return;
      }
    }
    // For linear plasmids, start must be ≤ end.
    if (!isCircular && start > resolvedEnd) {
      this.showValidationError("Start must be \u2264 end for linear plasmids.", this.formHandle?.endInput);
      return;
    }

    const { existingFeature, undoStack } = this.args;

    // Block silent duplicate-name features on the create
    // path. Routes through the shared `resolveDuplicateName` helper so this
    // modal and add-feature-modal share the conflict UX. Skip on the edit
    // path (existingFeature set) — that's a replace-by-id, not an append.
    let finalName = name;
    if (!existingFeature) {
      let liveFeatures = plasmid.features;
      try {
        const reader = this.app?.vault?.read ?? this.app?.vault?.cachedRead;
        if (typeof reader === "function") {
          const liveSource = await reader.call(this.app.vault, this.args.file);
          const body = extractPlasmidBlockBody(liveSource);
          const parsed = parsePlasmidBlock(body);
          if (parsed.ok) liveFeatures = parsed.plasmid.features;
        }
      } catch {
        // Advisory read fallback: vault.process owns the authoritative write.
      }
      // Exclude same-name+identical-coords matches (treated as edits
      // upstream) so the prompt only fires for genuine new-name conflicts.
      const relevantSiblings = liveFeatures.filter(
        (f) => !(f.start === start && f.end === resolvedEnd),
      );
      const resolution = await resolveDuplicateName(
        this.app,
        name,
        relevantSiblings,
        {
          contextLabel: "this plasmid",
          allowUseExisting: false,
          allowReplace: false,
        },
      );
      if (resolution.action === "cancel") {
        // User backed out; leave the modal open so they can adjust.
        return;
      }
      if (resolution.action === "rename") {
        if (resolution.newName !== name) {
          notify.warn(`Renamed to "${resolution.newName}" to avoid a duplicate of "${name}".`);
        }
        finalName = resolution.newName;
      }
    }

    this.clearValidationError();
    const fields = {
      name: finalName,
      start,
      end: resolvedEnd,
      strand: this.strand === "+" ? 1 as const : this.strand === "-" ? -1 as const : 0 as const,
      type: this.type,
      color: this.color,
      shape: this.shape === "auto" ? undefined : this.shape,
    };
    const patch = existingFeature ? Object.fromEntries(Object.entries(fields).filter(([key, value]) =>
      value !== (key === "shape" && existingFeature.feature.shape === "auto" ? undefined : existingFeature.feature[key as keyof Feature]))) : fields;

    if (existingFeature && Object.keys(patch).length === 0) {
      // Nothing changed: close quietly without writing or announcing an update.
      this.close();
      return;
    }

    this.isSaving = true;
    if (this.saveBtn) this.saveBtn.disabled = true;

    try {
      let undoSnapshot: string | null = null;
      let undoExpectedSnapshot: string | null = null;
      await this.app.vault.process(this.args.file, (src) => {
        undoSnapshot = extractPlasmidBlockBody(src);
        const nextSource = existingFeature
          ? replaceFeatureLineForMutation(src, {
            filePath: this.args.file.path,
            fallbackYamlIndex: existingFeature.yamlIndex,
            expectedFeature: existingFeature.feature,
            expectedFeatureId: existingFeature.feature.id,
            fields: patch,
          })
          : insertFeatureLine(src, serializeFeatureLine({ id: createMolBioId("mbf"), ...fields, strand: this.strand }));
        undoExpectedSnapshot = extractPlasmidBlockBody(nextSource);
        return existingFeature ? nextSource : refreshGeneratedFeatureCount(nextSource);
      });
      const changed = undoSnapshot !== undoExpectedSnapshot;
      if (existingFeature) {
        if (changed) notify.ok(`Updated feature "${finalName}"`);
      } else {
        notify.ok(`Added feature "${finalName}"`);
      }
      if (
        undoStack
        && undoSnapshot !== null
        && undoExpectedSnapshot !== null
        && undoSnapshot !== undoExpectedSnapshot
      ) {
        undoStack.push(this.args.file.path, {
          description: existingFeature
            ? `Edit feature "${existingFeature.feature.name}"`
            : `Create feature "${finalName}"`,
          snapshot: undoSnapshot,
          expectedSnapshot: undoExpectedSnapshot,
          timestamp: new Date().toISOString(),
        });
      }
      if (undoSnapshot !== undoExpectedSnapshot) {
        const detail = existingFeature
          ? featureEditActivityDetail(existingFeature.feature, fields)
          : `${finalName} at ${start}..${resolvedEnd}`;
        const recorded = await logActivity(this.app, this.args.file, existingFeature ? "edit-feature" : "add-feature", detail, "user");
        if (!recorded) notify.warn("The feature was saved, but its Activity entry could not be recorded.");
      }
      this.args.onSaved?.({ ...existingFeature?.feature, ...fields });
      this.close();
    } catch (err) {
      notify.error("Save feature", err);
      this.isSaving = false;
      if (this.saveBtn) this.saveBtn.disabled = false;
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
