import { viewAction } from "./view-action";
import { type App, type Notice, TFile } from "obsidian";
import { assertPrimerLibraryOutsideExports, fallbackPrimerLibraryPath, findActivePrimerLibraryFile, findUserPrimerLibraryFile, isBundledSamplePrimerPath, rememberPrimerLibrary } from "../primer-library-file";
import { addPrimerLibraryView, needsPrimerLibraryView, parsePrimerLibrary, primerNameComparisonKey, serializePrimerLibrary, validatePrimer, type LibraryPrimer } from "../plasmid/primer-library";
import { PRIMER_TM_METHOD, tmNearestNeighbor } from "../plasmid/primer";
import { parsePlasmidBlock } from "../plasmid/parse";
import { extractFirstPlasmidBlock } from "../vault-utils";
import { ensureGeneratedOutputFolder } from "../vault-names";
import { computeTemplateBasesRevision } from "../result-source-revision";
import { openEditorsDiffer } from "../util/open-note-editor";
import { notify } from "../util/notify";
import { logActivity } from "./activity-log";
import { MolBioModal } from "./molbio-modal";
import { openReceiptFile } from "./molecular-workbench-navigation";
import { offerPrimerLibraryMigration } from "./primer-library-migration-modal";

export function activePrimerLibraryPath(app: App): string {
  const active = findActivePrimerLibraryFile(app);
  if (active && !isBundledSamplePrimerPath(active.path)) return active.path;
  return findUserPrimerLibraryFile(app)?.path ?? fallbackPrimerLibraryPath(app);
}

export function parentFolder(path: string): string {
  return path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
}

export const PRIMER_VIEW_NOTICE = "Older tables do not update when you save primers.";
/** The action always inserts into the current note, never a modal's old snapshot. */
export function addPrimerViewButton(parent: HTMLElement, app: App, file: TFile, onAdded: () => void | Promise<void>): void {
  const originalPath = file.path;
  const button = parent.createEl("button", { text: "Add table view", attr: { type: "button" } });
  button.addEventListener("click", viewAction("Add table view", async () => {
    if (button.disabled) return;
    button.disabled = true;
    try {
      const insert = (source: string): string => {
        if (file.path !== originalPath || app.vault.getAbstractFileByPath(originalPath) !== file) {
          throw new Error("The primer note changed. Reopen the library and try again.");
        }
        assertPrimerLibraryOutsideExports(app, file.path);
        return addPrimerLibraryView(source);
      };
      await app.vault.process(file, insert);
      await onAdded();
    } catch (error) {
      notify.error("Add table view", error);
      button.disabled = false;
    }
  }));
}

/** Save confirmations offer the same opt-in view as the library modal. */
export function notifyPrimerLibraryView(app: App, file: TFile, source: string, onAdded?: () => void | Promise<void>): void {
  if (!needsPrimerLibraryView(source)) return;
  const fragment = document.createDocumentFragment();
  const message = fragment.appendChild(document.createElement("span"));
  message.textContent = PRIMER_VIEW_NOTICE + " ";
  let notice: Notice | undefined;
  addPrimerViewButton(message, app, file, async () => { notice?.hide(); await onAdded?.(); });
  notice = notify.actionable(fragment, 8000);
}

export function notifyPrimerSaved(app: App, file: TFile, message: string, doc: Document, beforeOpen?: () => void, host?: HTMLElement): HTMLButtonElement {
  const fragment = doc.createDocumentFragment();
  fragment.append(message + " ");
  const open = doc.createElement("button");
  open.type = "button";
  open.textContent = "Open library note";
  fragment.append(open);
  let dismiss: () => void;
  if (host) {
    host.querySelector(":scope > .molbio-primer-save-receipt")?.remove();
    const receipt = host.createDiv({ cls: "molbio-primer-save-receipt", attr: { role: "status" } });
    receipt.append(fragment);
    dismiss = () => receipt.remove();
  } else {
    const notice = notify.actionable(fragment);
    dismiss = () => notice.hide();
  }
  open.addEventListener("click", viewAction("Open library note", async () => {
    try {
      open.disabled = true;
      beforeOpen?.();
      await openReceiptFile(app, file);
      dismiss();
    } catch (err) {
      open.disabled = false;
      notify.error("Open library note", err);
    }
  }));
  return open;
}

/** Use the bridge's appendix-only writer even if the initiating view closed. */
export async function recordPrimerActivity(app: App, path: string, action: string, detail: string): Promise<string | null> {
  const file = app.vault.getAbstractFileByPath(path);
  if (!(file instanceof TFile)) return null;
  let savedSource: string | null = null;
  const recorded = await logActivity(app, file, action, detail, "user", {
    operationId: action,
    actorClient: "user",
    outputNotePath: file.path,
    resultStatus: "succeeded",
  }, undefined, {
    appendixOnly: true,
    canAppend: (source) => !openEditorsDiffer(app, file.path, source),
    onSaved: (source) => { savedSource = source; },
  });
  if (!recorded) notify.warn("The change was saved, but its Activity entry could not be recorded.");
  return savedSource;
}

export const PURPOSE_OPTIONS: NonNullable<LibraryPrimer["purpose"]>[] = [
  "forward",
  "reverse",
  "sequencing",
  "cloning",
  "other",
];

/** A stored value to one decimal, or a dash when the record has none. */
export function primerNumber(value: number | undefined): string {
  return value !== undefined && Number.isFinite(value) ? value.toFixed(1) : "—";
}

let primerLibraryControlId = 0;

export function nextPrimerLibraryControlId(prefix: string): string {
  primerLibraryControlId += 1;
  return `molbio-primer-library-${prefix}-${primerLibraryControlId}`;
}

/** Single primers and pairs share the same destination and atomic checks. */
export async function appendDesignedPrimers(app: App, primers: readonly LibraryPrimer[], validateBeforeWrite: (() => void) | undefined, path: string): Promise<string> {
  assertPrimerLibraryOutsideExports(app, path);
  const file = app.vault.getAbstractFileByPath(path);
  let savedSource = "";
  const append = (src = ""): string => {
    validateBeforeWrite?.();
    assertPrimerLibraryOutsideExports(app, file?.path ?? path);
    const doc = parsePrimerLibrary(src);
    for (const primer of primers) {
      validatePrimer(primer, { existing: doc.primers });
      doc.primers.push(primer);
    }
    return savedSource = serializePrimerLibrary(doc, src);
  };
  if (file instanceof TFile) {
    await app.vault.process(file, append);
    notifyPrimerLibraryView(app, file, savedSource);
  } else {
    await ensureGeneratedOutputFolder(app, parentFolder(path));
    await app.vault.create(path, append());
  }
  rememberPrimerLibrary(app, path);
  return path;
}

function primerSaveNote(sequence: string, tail: string | undefined, tm: number | undefined, notes: string): { note?: string } {
  const annealing = sequence.slice(tail?.length ?? 0);
  const annealingTm = tm ?? (tail && /^[ACGT]+$/.test(annealing) ? tmNearestNeighbor(annealing) : undefined);
  const meta = tail ? `Annealing part: ${annealing.length} nt · Tm ${Number.isFinite(annealingTm) ? annealingTm!.toFixed(1) + " °C" : "unknown"}.` : "";
  const note = [meta, notes.trim()].filter(Boolean).join(" ");
  return note ? { note } : {};
}

export interface PrimerSaveSource {
  templateName: string;
  templatePath?: string;
  bindingStart: number;
  bindingEnd: number;
  strand: 1 | -1;
}

export interface SaveToLibraryOptions {
  /** Scientific input captured when the positioned primers were designed. */
  templateRevision?: ReturnType<typeof computeTemplateBasesRevision>;
  suggestedName?: string;
  suggestedNote?: string;
  libraryPath?: string;
  templatePath?: string;
  annealingTm?: number;
  tail?: string;
  source?: PrimerSaveSource;
  reusedPrimer?: string;
  onOpenLibrary?: () => void;
  receiptHost?: () => HTMLElement | null;
  companion?: {
    sequence: string;
    tm?: number;
    gc?: number;
    tail?: string;
    annealingTm?: number;
    suggestedName: string;
    source?: PrimerSaveSource;
  };
}

export class SaveToLibraryDialog extends MolBioModal {
  private readonly sequence: string;
  private readonly tm: number | undefined;
  private readonly gc: number | undefined;
  private readonly suggestedPurpose: NonNullable<LibraryPrimer["purpose"]>;
  private readonly onSaved: (() => void) | null;
  private readonly options: SaveToLibraryOptions;

  constructor(
    app: App,
    sequence: string,
    tm: number | undefined,
    gc: number | undefined,
    suggestedPurpose: NonNullable<LibraryPrimer["purpose"]>,
    onSaved?: () => void,
    options: SaveToLibraryOptions = {},
  ) {
    super(app, { title: options.companion ? "Save primer pair" : `Save ${suggestedPurpose} primer`, size: "sm" });
    this.sequence = sequence;
    this.tm = tm;
    this.gc = gc;
    this.suggestedPurpose = suggestedPurpose;
    // Optional success callback: fires after a successful save so the opener can
    // clear any in-progress form draft (a saved-to-library primer is committed, so
    // the primer-design modal's recovery banner is no longer needed).
    this.onSaved = onSaved ?? null;
    this.options = options;
  }

  async onOpen(): Promise<void> {
    super.onOpen();
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("molbio-save-to-library-dialog");
    // Name suggestions and the eventual write belong to the same library,
    // even if another dialog changes the last-used library in the meantime.
    const libraryPath = this.options.libraryPath ?? activePrimerLibraryPath(this.app);
    const reviewedLibrary = this.app.vault.getAbstractFileByPath(libraryPath);

    const summary = contentEl.createDiv({ cls: "molbio-save-to-library-summary" });
    if (this.options.reusedPrimer) summary.createEl("p", { text: `Saved as ${this.options.reusedPrimer}` });
    const addPrimerSummary = (sequence: string, tm: number | undefined, gc: number | undefined, tail?: string, annealingTm?: number): void => {
      const code = summary.createEl("code");
      // Balanced, unbroken groups prevent a long oligo wrapping to one base.
      const groups = sequence.length > 40 ? Math.ceil(sequence.length / 10) : 1;
      const width = Math.floor(sequence.length / groups);
      let offset = 0;
      for (let index = 0; index < groups; index++) {
        const length = width + (index < sequence.length % groups ? 1 : 0);
        if (index) code.appendChild(document.createTextNode(" "));
        if (groups === 1) code.textContent = sequence;
        else code.createSpan({ text: sequence.slice(offset, offset + length) });
        offset += length;
      }
      const tmLabel = tail ? "Full Tm" : "Tm";
      const annealing = tail ? ` · Annealing Tm ${Number.isFinite(annealingTm) ? `${primerNumber(annealingTm)}\u00a0°C` : "unknown"}` : "";
      summary.createSpan({
        text: `${tmLabel} ${Number.isFinite(tm) ? `${primerNumber(tm)}\u00a0°C` : "unknown"}${annealing} · GC ${Number.isFinite(gc) ? `${primerNumber(gc)}%` : "unknown"}`,
        ...(Number.isFinite(tm) || Number.isFinite(annealingTm) ? { attr: { title: PRIMER_TM_METHOD } } : {}),
      });
    };
    addPrimerSummary(this.sequence, this.tm, this.gc, this.options.tail, this.options.annealingTm);
    if (this.options.companion) {
      addPrimerSummary(this.options.companion.sequence, this.options.companion.tm, this.options.companion.gc, this.options.companion.tail, this.options.companion.annealingTm);
    }

    const form = contentEl.createEl("form", { cls: "molbio-save-to-library-form" });

    // Allocate the error id up front so the name input can reference it (the
    // only field that fires a validation error in this dialog).
    const errorElId = nextPrimerLibraryControlId("save-error");

    const nameRow = form.createDiv({ cls: "molbio-save-to-library-row" });
    const nameId = nextPrimerLibraryControlId("save-name");
    nameRow.createEl("label", {
      text: this.options.companion ? "Forward name" : "Name",
      cls: "molbio-save-to-library-label",
      attr: { for: nameId },
    });
    const nameInput = nameRow.createEl("input", {
      cls: "molbio-save-to-library-input",
      attr: {
        id: nameId,
        type: "text",
        placeholder: "M13_fwd",
        "aria-describedby": errorElId,
        "aria-invalid": "false",
      },
    });
    nameInput.value = this.options.suggestedName?.trim()
      || `${this.options.source?.templateName ?? "Untitled"} ${this.suggestedPurpose} primer`;
    // Clear stale aria-invalid as soon as the user starts correcting.
    let nameEdited = false;
    nameInput.addEventListener("input", () => {
      nameEdited = true;
      nameInput.setAttribute("aria-invalid", "false");
    });

    let companionNameInput: HTMLInputElement | null = null;
    if (this.options.companion) {
      const companionRow = form.createDiv({ cls: "molbio-save-to-library-row" });
      const companionId = nextPrimerLibraryControlId("save-companion-name");
      companionRow.createEl("label", {
        text: "Reverse name",
        cls: "molbio-save-to-library-label",
        attr: { for: companionId },
      });
      companionNameInput = companionRow.createEl("input", {
        cls: "molbio-save-to-library-input",
        attr: { id: companionId, type: "text", "aria-describedby": errorElId },
      });
      companionNameInput.value = this.options.companion.suggestedName;
      let companionNameEdited = false;
      companionNameInput.addEventListener("input", () => {
        companionNameEdited = true;
        companionNameInput?.removeAttribute("aria-invalid");
      });
      nameInput.addEventListener("input", () => {
        if (companionNameEdited || !companionNameInput) return;
        const forwardSuffix = nameInput.value.match(/([ _-]?F)$/i)?.[1];
        const reverseSuffix = this.options.companion!.suggestedName.match(/([ _-]?R)$/i)?.[1];
        companionNameInput.value = forwardSuffix && reverseSuffix
          ? `${nameInput.value.slice(0, -forwardSuffix.length)}${reverseSuffix}`
          : `${nameInput.value.trim()} R`;
      });
    }

    let purposeSel: HTMLSelectElement | null = null;
    if (!this.options.companion) {
      const purposeRow = form.createDiv({ cls: "molbio-save-to-library-row" });
      const purposeId = nextPrimerLibraryControlId("save-purpose");
      purposeRow.createEl("label", {
        text: "Purpose",
        cls: "molbio-save-to-library-label",
        attr: { for: purposeId },
      });
      purposeSel = purposeRow.createEl("select", {
        cls: "molbio-save-to-library-input",
        attr: { id: purposeId },
      });
      for (const p of PURPOSE_OPTIONS) {
        purposeSel.createEl("option", { value: p, text: p });
      }
      purposeSel.value = this.suggestedPurpose;
    }

    const noteLabel = form.createEl("label", { text: "Notes (optional)" });
    const notes = noteLabel.createEl("textarea", { attr: { rows: "1" } });
    notes.value = this.options.suggestedNote ?? "";
    const errorEl = form.createDiv({ cls: "molbio-save-to-library-error" });
    errorEl.id = errorElId;
    errorEl.setAttribute("role", "alert");
    errorEl.setAttribute("aria-live", "polite");
    errorEl.hide();

    form.createEl("p", { cls: "molbio-modal-hint", text: `Saves to ${libraryPath}` });
    // Frame: Cancel, then the primary at the right end (Tab follows the same order).
    const btnRow = form.createDiv({ cls: "molbio-save-to-library-btnrow" });
    btnRow.createEl("button", { text: "Cancel", attr: { type: "button" } }).addEventListener("click", () => this.close());
    const saveBtn = btnRow.createEl("button", {
      text: this.options.companion ? "Save pair" : "Save primer",
      cls: "mod-cta molbio-save-to-library-save-btn",
      attr: { type: "submit" },
    });
    form.addEventListener("submit", (event) => {
        event.preventDefault();
        if (saveBtn.disabled) return;
        errorEl.hide();
        nameInput.setAttribute("aria-invalid", "false");
        companionNameInput?.removeAttribute("aria-invalid");
        const name = nameInput.value.trim();
        const purpose = (purposeSel?.value as LibraryPrimer["purpose"] | undefined) ?? "forward";

        const companion = this.options.companion;
        const companionName = companionNameInput?.value.trim() ?? "";
        let invalidInput = nameInput;
        try {
          validatePrimer({ name, sequence: this.sequence, tm: this.tm, gc: this.gc, purpose });
          if (companion) {
            invalidInput = companionNameInput!;
            validatePrimer({ name: companionName, sequence: companion.sequence, tm: companion.tm, gc: companion.gc, purpose: "reverse" }, {
              existing: [{ name, sequence: this.sequence, tm: this.tm, gc: this.gc, purpose, createdAt: "" }],
            });
          }
        } catch (e) {
          errorEl.setText(e instanceof Error ? e.message : String(e));
          errorEl.style.removeProperty("display");
          invalidInput.setAttribute("aria-invalid", "true");
          invalidInput.focus();
          return;
        }

        const primer: LibraryPrimer = {
          name,
          sequence: this.sequence,
          tm: this.tm,
          gc: this.gc,
          purpose,
          createdAt: new Date().toISOString(),
          ...this.options.source,
          ...primerSaveNote(this.sequence, this.options.tail, this.options.annealingTm, notes.value),
        };
        const companionPrimer: LibraryPrimer | null = companion ? {
          name: companionName,
          sequence: companion.sequence,
          tm: companion.tm,
          gc: companion.gc,
          purpose: "reverse",
          createdAt: new Date().toISOString(),
          ...companion.source,
          ...primerSaveNote(companion.sequence, companion.tail, companion.annealingTm, notes.value),
        } : null;

        saveBtn.setAttribute("disabled", "true");
        // appendPrimer throws on duplicate names. Surface the error inline and flag
        // the name input so the user can rename and retry without losing the rest of
        // the dialog state.
        void (async () => {
          const checkTemplate = await this.captureTemplateGuard();
          const validateBeforeWrite = () => {
            checkTemplate?.();
            if (this.app.vault.getAbstractFileByPath(libraryPath) !== reviewedLibrary
              || (reviewedLibrary && reviewedLibrary.path !== libraryPath)) {
              throw new Error("The primer library changed location or was replaced. Reopen the save dialog.");
            }
          };
          return appendDesignedPrimers(this.app, companionPrimer ? [primer, companionPrimer] : [primer], validateBeforeWrite, libraryPath);
        })()
          .then(async (path) => {
            for (const saved of companionPrimer ? [primer, companionPrimer] : [primer]) {
              await recordPrimerActivity(this.app, path, "add-primer", `Added primer ${saved.name} (${saved.sequence.length} nt)`);
            }
            const message = companionPrimer ? `Saved primer pair to ${path}.` : `Saved "${name}" to ${path}.`;
            const library = companionPrimer || this.options.receiptHost ? this.app.vault.getAbstractFileByPath(path) : null;
            const doc = this.contentEl.ownerDocument;
            // Notify opener (e.g. primer-design modal clears its draft)
            // BEFORE closing so a thrown callback doesn't strand the
            // dialog open.
            try { this.onSaved?.(); } catch (e) { console.warn("[molbio.save-to-library] onSaved threw", e); }
            this.closeNow();
            if (library instanceof TFile) {
              const host = this.options.receiptHost?.() ?? undefined;
              const open = notifyPrimerSaved(this.app, library, message, doc, this.options.onOpenLibrary, host);
              if (host || !this.options.receiptHost) open.focus();
            } else notify.ok(message);
          })
          .catch((err) => {
            const msg = err instanceof Error ? err.message : String(err);
            const isDuplicateName = msg.startsWith("Primer name already exists");
            errorEl.setText(isDuplicateName ? msg : `Save failed: ${msg}`);
            errorEl.style.removeProperty("display");
            offerPrimerLibraryMigration(errorEl, this.app, libraryPath, err);
            if (isDuplicateName) {
              const invalid = companionNameInput && msg.endsWith(`"${companionName}".`) ? companionNameInput : nameInput;
              invalid.setAttribute("aria-invalid", "true");
              invalid.focus();
              invalid.select();
            }
            saveBtn.removeAttribute("disabled");
          });
    });
    requestAnimationFrame(() => {
      if (nameInput.isConnected) {
        nameInput.focus();
        nameInput.select();
      }
    });
    // Resolve collisions when the save dialog opens so names saved since the
    // design ran are included. Keep the short record stem and the user's edits.
    const suggested = nameInput.value;
    const companionSuggested = companionNameInput?.value;
    saveBtn.disabled = true;
    const session = this.captureModalSession();
    try {
      const existing = reviewedLibrary instanceof TFile ? parsePrimerLibrary(await this.app.vault.cachedRead(reviewedLibrary)).primers : [];
      if (!this.isModalSessionCurrent(session)) return;
      const names = new Set(existing.map((primer) => primerNameComparisonKey(primer.name)));
      const unique = (stem: string): string => {
        let name = stem;
        for (let suffix = 2; names.has(primerNameComparisonKey(name)); suffix++) name = `${stem}-${suffix}`;
        names.add(primerNameComparisonKey(name));
        return name;
      };
      if (nameInput.value === suggested) nameInput.value = unique(suggested);
      else names.add(primerNameComparisonKey(nameInput.value));
      if (companionNameInput && companionNameInput.value === companionSuggested) {
        companionNameInput.value = unique(companionSuggested);
      }
      saveBtn.disabled = false;
      // Assigning .value collapses the selection made at open; select the name now shown so typing replaces it.
      if (!nameEdited && nameInput.ownerDocument.activeElement === nameInput) nameInput.select();
    } catch (error) {
      if (!this.isModalSessionCurrent(session)) return;
      errorEl.setText(`Could not read the primer library: ${error instanceof Error ? error.message : String(error)}`);
      errorEl.style.removeProperty("display");
    }
  }

  /** Read the template once, then check its identity again inside the library
   * write. No asynchronous work occurs between that final check and insertion. */
  private async captureTemplateGuard(): Promise<(() => void) | undefined> {
    const revision = this.options.templateRevision;
    if (!revision) return undefined;
    const path = this.options.templatePath ?? this.options.source?.templatePath;
    const file = path ? this.app.vault.getAbstractFileByPath(path) : null;
    const changed = (): never => {
      throw new Error("The template changed; reopen primer design and redesign before saving.");
    };
    if (!(file instanceof TFile)) return changed();
    const { mtime, size } = file.stat;
    const validate = (): void => {
      if (file.path !== path || this.app.vault.getAbstractFileByPath(path) !== file
        || file.stat.mtime !== mtime || file.stat.size !== size) changed();
    };
    const source = await this.app.vault.read(file);
    validate();
    const block = extractFirstPlasmidBlock(source);
    const parsed = block ? parsePlasmidBlock(block) : null;
    if (!parsed?.ok || computeTemplateBasesRevision(parsed.plasmid) !== revision) return changed();
    return validate;
  }

  onClose(): void {
    this.contentEl.empty();
    super.onClose();
  }
}
