/**
 * create-primer-modal.ts — Modal to create a new primer from an active
 * linear sequence selection.
 *
 * The selected subsequence is pre-filled and read-only. The user provides a
 * name (required), purpose, and optional note, then clicks "Save" to append
 * the primer to Primers.md via parsePrimerLibrary / serializePrimerLibrary.
 *
 * Tm and GC% are computed automatically via tmNearestNeighbor / gcContent.
 *
 * Registered via eager import in linear-sequence-view.ts.
 */

import { App, Setting, TFile, type EventRef } from "obsidian";
import { notify } from "../util/notify";
import { MolBioModal } from "./molbio-modal";
import { setButtonDisabledReason } from "./ui-utils";
import { notifyPrimerLibraryView, notifyPrimerSaved, userPrimerLibraryPath } from "./primer-library-modal";
import { ensureGeneratedOutputFolder } from "../vault-names";
import { generatedFolders } from "../molbio-folders";
import { PRIMER_TM_METHOD, tmNearestNeighbor } from "../plasmid/primer";
import { gcContent } from "../plasmid/bio";
import {
  buildLibraryPrimerFromSelection,
  parsePrimerLibrary,
  serializePrimerLibrary,
  validatePrimer,
} from "../plasmid/primer-library";

// ────────────────────────────────────────────────────────────────────────────
// Public API
// ────────────────────────────────────────────────────────────────────────────

export interface CreatePrimerFromSelectionModalArgs {
  app: App;
  sequence: string;        // selected subsequence, uppercase
  defaultStrand?: "forward" | "reverse";
  defaultName?: string;
  /**
   * Optional pre-filled value for the Note field. Used by handoffs that
   * want to attribute the primer to a source note (J3: CRISPR → primer
   * library passes the plasmid being scanned).
   */
  defaultNote?: string;
  /**
   * Optional pre-selected purpose; falls back to defaultStrand when only the
   * forward/reverse strand is meaningful. Lets CRISPR handoff (J3) lock the
   * primer to the "other" / "cloning" purpose where neither strand fits.
   */
  defaultPurpose?: "forward" | "reverse" | "sequencing" | "cloning" | "other";
  /**
   * Wave-K: optional parent note threaded through by handoffs that
   * have a TFile in hand (e.g. CRISPR scan → primer library). The shared
   * Primers.md has no per-primer frontmatter to host a `molbio-parent-notes`
   * key, so the modal prepends a `[[basename]]` wiki-link to the primer's
   * `note` field so the provenance survives as searchable, navigable text.
   */
  sourceFile?: TFile;
  onSaved?: () => void;
}

type Purpose = "forward" | "reverse" | "sequencing" | "cloning" | "other";

type Destination = { path: string; entry: TFile | "folder" | null };

/** `samples`: the folder of the bundled sample primers, when they exist, so a new note says they stay there. */
function destinationLabel({ path, entry }: Destination, samples?: string): string {
  const cut = path.lastIndexOf("/") + 1;
  const name = path.slice(cut);
  const location = cut ? path.slice(0, cut) : "the vault's top folder";
  // A folder that ends a sentence drops its trailing slash: "in Plasmids. Rename it".
  const ending = cut ? path.slice(0, cut - 1) : location;
  if (entry === "folder") {
    return `A folder named ${name} is in the way in ${ending}. Rename it, or save from another note.`;
  }
  return entry ? `Saves to ${name} in ${location}`
    : samples ? `Saves to a new note, ${name}, in ${ending}. The sample primers stay in ${samples}.`
    : `Saves to a new note, ${name}, in ${location}`;
}

export class CreatePrimerFromSelectionModal extends MolBioModal {
  private readonly args: CreatePrimerFromSelectionModalArgs;

  // Form state
  private name: string;
  private purpose: Purpose;
  private note: string;
  private destinationHint?: HTMLElement;
  private previewedDestination?: Destination;
  private saveButton?: HTMLButtonElement;
  private destinationEvents: EventRef[] = [];
  private receiptAction?: HTMLButtonElement;
  // Element to restore focus to on close (the control that opened this modal).
  private opener: HTMLElement | null = null;

  constructor(args: CreatePrimerFromSelectionModalArgs) {
    super(args.app, { title: "Create primer from selection" });
    this.args = args;
    this.name = args.defaultName ?? "";
    // defaultPurpose wins over defaultStrand when both are supplied; the
    // CRISPR handoff (J3) needs "other" while strand-from-selection callers
    // continue to pass "forward"/"reverse" via defaultStrand.
    this.purpose = args.defaultPurpose ?? args.defaultStrand ?? "forward";
    // Wave-K: when a handoff supplies a sourceFile, prepend a wiki-
    // link to the primer's `note` so provenance survives in the shared
    // Primers.md library (which has no per-primer frontmatter). We dedupe
    // against any wiki-link the caller already embedded so the prepend stays
    // idempotent.
    const baseNote = args.defaultNote ?? "";
    if (args.sourceFile) {
      const wikiLink = `[[${args.sourceFile.basename}]]`;
      this.note = baseNote.includes(wikiLink)
        ? baseNote
        : (baseNote.length > 0 ? `${wikiLink} — ${baseNote}` : wikiLink);
    } else {
      this.note = baseNote;
    }
  }

  onOpen(): void {
    super.onOpen();
    // Capture the previously focused element BEFORE the modal grabs focus,
    // so we can restore focus there on close rather than jumping to seq-root.
    const active = document.activeElement;
    if (active instanceof HTMLElement && active !== document.body) {
      this.opener = active;
    }

    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("molbio-create-primer-modal");

    const seq = this.args.sequence.toUpperCase();
    const seqLen = seq.length;

    // Compute stats for display.
    let tmDisplay = "n/a";
    let gcDisplay = "n/a";
    if (/^[ACGT]+$/.test(seq)) {
      try {
        const tm = tmNearestNeighbor(seq);
        tmDisplay = `${tm.toFixed(1)} °C`;
      } catch { /* Tm remains unknown when the calculation is unavailable. */ }
      try {
        const gc = gcContent(seq);
        gcDisplay = `${gc.toFixed(1)} %`;
      } catch { /* GC remains unknown when the calculation is unavailable. */ }
    }

    // Info line.
    contentEl.createEl("p", {
      text: `Selected sequence: ${seqLen} bp`,
      cls: "molbio-modal-hint",
    });

    // Stats badges.
    const statsEl = contentEl.createEl("p", { cls: "molbio-primer-stats" });
    statsEl.createEl("span", {
      text: `Tm: ${tmDisplay}`,
      cls: "molbio-primer-stat-badge",
      ...(tmDisplay !== "n/a" ? { attr: { title: PRIMER_TM_METHOD } } : {}),
    });
    statsEl.createEl("span", { text: " · " });
    statsEl.createEl("span", { text: `GC: ${gcDisplay}`, cls: "molbio-primer-stat-badge" });

    // Name field — auto-focused, Enter triggers save.
    let nameInput: HTMLInputElement | null = null;

    new Setting(contentEl).setName("Name").addText((text) => {
      text.setPlaceholder("e.g. M13_fwd");
      text.setValue(this.name);
      text.onChange((v) => (this.name = v));
      nameInput = text.inputEl;
      nameInput.addEventListener("keydown", (e: KeyboardEvent) => {
        if (e.key === "Enter") {
          e.preventDefault();
          void this.handleSave();
        }
      });
    });

    // Sequence (read-only).
    new Setting(contentEl).setName("Sequence").addTextArea((ta) => {
      ta.setValue(seq);
      ta.inputEl.readOnly = true;
      ta.inputEl.rows = 2;
      ta.inputEl.addClass("molbio-primer-seq-readonly");
    });

    // Purpose dropdown.
    new Setting(contentEl).setName("Purpose").addDropdown((dd) => {
      dd.addOption("forward", "Forward");
      dd.addOption("reverse", "Reverse");
      dd.addOption("sequencing", "Sequencing");
      dd.addOption("cloning", "Cloning");
      dd.addOption("other", "Other");
      dd.setValue(this.purpose);
      dd.onChange((v) => (this.purpose = v as Purpose));
    });

    // Note (optional).
    new Setting(contentEl).setName("Note").addText((text) => {
      text.setPlaceholder("Designed against pUC19 lacZ-α");
      text.setValue(this.note);
      text.onChange((v) => (this.note = v));
    });

    this.destinationHint = contentEl.createEl("p", {
      cls: "molbio-modal-hint",
      attr: { "aria-live": "polite" },
    });

    // Save / Cancel buttons.
    new Setting(contentEl)
      .addButton((btn) =>
        btn.setButtonText("Cancel").onClick(() => this.close()),
      )
      .addButton((btn) => {
        this.saveButton = btn.buttonEl;
        btn
          .setButtonText("Save")
          .setCta()
          .onClick(() => {
            void this.handleSave();
          });
      });
    this.showDestination(this.resolveDestination());
    const { vault } = this.app;
    if (typeof vault.on === "function") {
      const refreshBlocked = () => {
        // A writable preview stays pinned until Save checks it.
        const current = this.resolveDestination();
        if (this.saveButton?.disabled || current.entry === "folder") {
          this.showDestination(current);
        }
      };
      this.destinationEvents = [vault.on("create", refreshBlocked), vault.on("rename", refreshBlocked),
        vault.on("delete", refreshBlocked)];
    }

    // Auto-focus through the lifecycle-aware base helper so a delayed callback
    // from a closed modal cannot steal focus from its successor.
    this.focusInitialControl(nameInput);

    // Cmd/Ctrl+Enter = quick submit.
    this.scope.register(["Mod"], "Enter", () => {
      void this.handleSave();
      return false;
    });
  }

  onClose(): void {
    for (const ref of this.destinationEvents) this.app.vault.offref(ref);
    this.destinationEvents = [];
    this.saveButton = undefined;
    this.previewedDestination = undefined;
    this.destinationHint = undefined;
    this.contentEl.empty();
    // Restore focus to the opener if the save handler didn't already do so.
    // We use document.activeElement === body as a heuristic: if focus has
    // already moved somewhere meaningful (e.g. a Notice toast or the save
    // handler restored it), leave it alone.
    if (this.opener && document.contains(this.opener) && document.activeElement === document.body) {
      this.opener.focus();
    }
    // With no control left to return to, a keyboard user would Tab through the whole page to reach the
    // receipt, which is gone in a few seconds. Wait out the page's own re-render, then hand the action focus.
    const receipt = this.receiptAction;
    this.receiptAction = undefined;
    if (receipt) window.setTimeout(() => { if (!document.activeElement || document.activeElement === document.body) receipt.focus({ preventScroll: true }); }, 150);
    super.onClose();
  }

  private resolveDestination(): Destination {
    const path = userPrimerLibraryPath(this.app, this.args.sourceFile?.path);
    const entry = this.app.vault.getAbstractFileByPath(path);
    return { path, entry: !entry || entry instanceof TFile ? entry : "folder" };
  }

  private showDestination(destination: Destination): void {
    this.previewedDestination = destination;
    const samples = generatedFolders(this.app, "Samples").find((folder) => this.app.vault.getAbstractFileByPath(`${folder}/Primers.md`));
    const label = destinationLabel(destination, samples);
    if (this.destinationHint) this.destinationHint.textContent = label;
    setButtonDisabledReason(this.saveButton, destination.entry === "folder", label, this.destinationHint);
  }

  private async handleSave(): Promise<void> {
    const name = this.name.trim();
    if (!name) {
      notify.warn("Primer name is required.");
      return;
    }

    const seq = this.args.sequence.toUpperCase();
    if (seq.length < 10 || seq.length > 60) {
      notify.warn("Primer sequence must be 10–60 bp.");
      return;
    }

    const newPrimer = buildLibraryPrimerFromSelection(
      seq,
      name,
      this.purpose,
      this.note.trim() || undefined,
    );

    let expected = this.previewedDestination ?? this.resolveDestination();
    const destinationChanged = new Error("The library destination changed. Check the location and save again.");
    const isCurrent = () => {
      const current = this.resolveDestination();
      if (current.path === expected.path && current.entry === expected.entry) return true;
      this.showDestination(current);
      return false;
    };

    try {
      if (!isCurrent()) throw destinationChanged;
      let primersFile = expected.entry;
      if (primersFile === "folder") return;
      if (!primersFile) {
        // Start a user library when only the bundled sample exists.
        await ensureGeneratedOutputFolder(this.app, expected.path.split("/").slice(0, -1).join("/"));
        if (!isCurrent()) throw destinationChanged;
        primersFile = await this.app.vault.create(
          expected.path,
          serializePrimerLibrary({ primers: [] }),
        );
        expected = { path: expected.path, entry: primersFile };
        this.showDestination(expected);
      }

      if (!(primersFile instanceof TFile)) {
        notify.error("Create or find Primers.md", "Vault rejected the request");
        return;
      }

      // Preflight for feedback; validate again against the atomic write source.
      const existingSrc = await this.app.vault.read(primersFile);
      const existingLib = parsePrimerLibrary(existingSrc);
      try {
        validatePrimer(
          {
            name: newPrimer.name,
            sequence: newPrimer.sequence,
            tm: newPrimer.tm,
            gc: newPrimer.gc,
            purpose: newPrimer.purpose,
          },
          { existing: existingLib.primers },
        );
      } catch (validationErr) {
        if (!isCurrent()) throw destinationChanged;
        notify.warn(validationErr instanceof Error ? validationErr.message : String(validationErr));
        return;
      }

      let savedSource = "";
      await this.app.vault.process(primersFile, (src) => {
        if (!isCurrent()) throw destinationChanged;
        if (src !== existingSrc) {
          throw new Error("The library note changed. Check the destination and save again.");
        }
        const lib = parsePrimerLibrary(src);
        validatePrimer(newPrimer, { existing: lib.primers });
        lib.primers.push(newPrimer);
        return savedSource = serializePrimerLibrary(lib, src);
      });

      notifyPrimerLibraryView(this.app, primersFile, savedSource);
      this.receiptAction = this.showSavedPrimer(name, primersFile);
      this.args.onSaved?.();
      // Restore focus to the opener (the control that launched this modal).
      // Falls back to .molbio-seq-root if the opener is gone, then body.
      const restoreTarget =
        (this.opener && document.contains(this.opener) ? this.opener : null) ??
        document.querySelector<HTMLElement>(".molbio-seq-root");
      restoreTarget?.focus();
      this.close();
    } catch (err) {
      if (err === destinationChanged || !isCurrent()) notify.warn(destinationChanged.message);
      else notify.error("Save primer", err);
    }
  }

  private showSavedPrimer(name: string, file: TFile): HTMLButtonElement | undefined {
    const message = `Saved primer "${name}" to ${file.path}.`;
    const doc = this.contentEl?.ownerDocument ?? document;
    if (Array.from(doc.querySelectorAll(".modal-container:not(.is-closing) .modal")).some(modal => modal !== this.modalEl)) {
      notify.ok(message);
      return undefined;
    }
    return notifyPrimerSaved(this.app, file, message, doc);
  }
}
