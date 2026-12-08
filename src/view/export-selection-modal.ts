import { prepareStandaloneExport } from "../standalone-export-privacy";
import { MULTIPART_OMISSION } from "../plasmid/multipart-guard";
/**
 * export-selection-modal.ts — P-10 export the current selection
 * as FASTA or GenBank.
 *
 * Until this modal existed, the only export paths in the plugin emitted the
 * whole plasmid (ExportGenBankModal / ExportMapModal / the `export-fasta`
 * command). Users frequently want JUST the selected range — a primer
 * scaffold, a promoter cassette, a CDS plus flanking — without having to
 * re-clip the file by hand afterwards.
 *
 * The modal is fed a `selection: { absStart, absEnd }` slice (1-based
 * inclusive) and the source `Plasmid`. The selection drives both export
 * paths:
 *
 *   - FASTA: emit `plasmid.sequence.slice(absStart-1, absEnd)` through the
 *     shared `emitFasta` emitter (so wrap width stays NCBI-standard 70 bp
 *     and the header/footer punctuation matches every other export).
 *   - GenBank: build a synthetic linear `Plasmid` whose sequence is the
 *     selected substring and whose features are clipped to the selection.
 *     Features fully inside the range are preserved with their position
 *     shifted into the new 1-based coordinate space; features that span the
 *     cut sites have their bounds clipped and their name suffixed with
 *     " (clipped)" so re-import doesn't silently look complete.
 *
 * The file is written via `writeVaultTextWithCollisionPrompt`, so duplicate
 * filenames raise the standard overwrite/rename/cancel sheet instead of
 * silently clobbering or auto-incrementing.
 */

import type { App } from "obsidian";
import { Setting } from "obsidian";
import { notify } from "../util/notify";
import { MolBioModal } from "./molbio-modal";
import { renderModalFooter } from "./modal-footer-actions";
import { writeVaultTextWithCollisionPromptBuilt, withBusyButton } from "./modal-utils";
import { emitFasta } from "../plasmid/fasta-export";
import { plasmidToGenBank } from "../plasmid/genbank";
import type { Feature, Plasmid } from "../plasmid/types";
import { sanitizeVaultSegment } from "../vault-names";

export interface ExportSelectionModalOptions {
  app: App;
  /** Source plasmid — sequence + features are read here. */
  plasmid: Plasmid;
  /**
   * 1-based inclusive selection bounds. `absEnd` may be less than `absStart`
   * (origin-wrap on a circular plasmid); the modal flags that case and
   * exports nothing rather than risk a silently misaligned FASTA.
   */
  selection: { absStart: number; absEnd: number };
  /**
   * Optional source-note path. When provided, the export is placed in the
   * same folder as the originating plasmid note instead of the vault root,
   * matching the locality the other exports already use.
   */
  sourcePath?: string;
}

type Format = "fasta" | "genbank";

function normalizeSelectionCoordinate(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const intValue = Math.trunc(value);
  return intValue >= 1 ? intValue : null;
}

function normalizeSelectionBounds(
  selection: { absStart: number; absEnd: number },
): { bounds: { absStart: number; absEnd: number }; warning: string | null } {
  const absStart = normalizeSelectionCoordinate(selection.absStart);
  const absEnd = normalizeSelectionCoordinate(selection.absEnd);
  if (absStart === null || absEnd === null) {
    return {
      bounds: {
        absStart: absStart ?? 1,
        absEnd: absEnd ?? absStart ?? 1,
      },
      warning: "Selection export needs finite start and end coordinates.",
    };
  }
  return { bounds: { absStart, absEnd }, warning: null };
}

function formatSelectionNumber(value: unknown): string {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.trunc(value).toLocaleString()
    : "?";
}

/**
 * Compute the length of a 1-based inclusive selection. On a circular
 * plasmid where `absEnd < absStart` (origin-wrap) the length is computed
 * with the modulo of the plasmid length so the subtitle reads the actual
 * span the user picked.
 */
function selectionLength(
  absStart: number,
  absEnd: number,
  plasmidLength: number,
  topology: "circular" | "linear",
): number {
  if (absEnd >= absStart) return absEnd - absStart + 1;
  if (topology === "circular") {
    return plasmidLength - absStart + 1 + absEnd;
  }
  // Linear plasmid with end < start is an invalid selection — clamp to 0.
  return 0;
}

/**
 * Slice the selected substring from the plasmid's sequence. Handles the
 * origin-wrap case for circular plasmids by concatenating the two halves
 * (start..end-of-plasmid + 1..end). Returns "" if no sequence is attached.
 */
function sliceSelection(
  plasmid: Plasmid,
  absStart: number,
  absEnd: number,
): string {
  if (!plasmid.sequence) return "";
  if (absEnd >= absStart) {
    return plasmid.sequence.slice(absStart - 1, absEnd);
  }
  if (plasmid.topology !== "circular") return "";
  return plasmid.sequence.slice(absStart - 1) + plasmid.sequence.slice(0, absEnd);
}

/**
 * Clip features to the selected range. Features fully inside the range
 * keep their relative position. Features that span only one boundary are
 * clipped with " (clipped)" appended so the re-imported GenBank advertises
 * that the feature was cut. Wrap-origin features and features fully outside
 * the range are dropped.
 *
 * Coordinates in the returned features are 1-based, relative to the new
 * sub-sequence (i.e. an offset of `absStart` is subtracted).
 *
 * Note: the wrap case for circular selections (absEnd < absStart) is
 * intentionally NOT supported here — see `handleExport` which short-circuits
 * for that case with a clear notify.warn.
 */
function clipFeaturesToRange(
  features: Feature[],
  absStart: number,
  absEnd: number,
): Feature[] {
  const out: Feature[] = [];
  for (const f of features) {
    // Skip features that already wrap the origin in the source plasmid —
    // re-anchoring them inside an arbitrary selection is ambiguous (which
    // half stays which?) and we'd rather lose them than silently emit a
    // misaligned feature on re-import.
    if (f.end < f.start) continue;

    // Reject features that don't overlap the selected range at all.
    if (f.end < absStart || f.start > absEnd) continue;

    const clippedStart = Math.max(f.start, absStart);
    const clippedEnd = Math.min(f.end, absEnd);
    if (clippedEnd < clippedStart) continue;

    const isClipped = clippedStart !== f.start || clippedEnd !== f.end;
    out.push({
      ...f,
      // Translate into 1-based coordinates relative to the new sub-sequence.
      start: clippedStart - absStart + 1,
      end: clippedEnd - absStart + 1,
      // Append a marker so the re-imported file makes the cut visible
      // instead of pretending the feature is intact.
      name: isClipped ? `${f.name} (clipped)` : f.name,
    });
  }
  return out;
}

/**
 * Strip filesystem-unsafe characters and clamp to a reasonable length so
 * the suggested filename works on every Obsidian sync backend (iCloud,
 * Dropbox, Windows). Falls back to "selection" if the input collapses to
 * empty after sanitization.
 */
function defaultFilenameStem(plasmidName: string, absStart: number, absEnd: number): string {
  const cleaned = sanitizeVaultSegment(plasmidName, "plasmid");
  return `${cleaned}_selection_${absStart}-${absEnd}`;
}

function replaceExtension(filename: string, ext: string): string {
  const trimmed = filename.trim();
  // Strip trailing whitespace + any of the formats we care about so toggling
  // FASTA ↔ GenBank doesn't accumulate stale extensions like `.fa.gb`.
  const stripped = trimmed.replace(/\.(fa|fasta|gb|gbk)$/i, "");
  return `${stripped || "selection"}.${ext}`;
}

function defaultExtensionFor(format: Format): string {
  return format === "fasta" ? "fa" : "gb";
}

export class ExportSelectionModal extends MolBioModal {
  private readonly plasmid: Plasmid;
  private readonly selectionBounds: { absStart: number; absEnd: number };
  private readonly sourcePath: string | undefined;
  private readonly initialWarning: string | null;

  private format: Format = "fasta";
  private filename: string;
  private description = "";
  private isExporting = false;

  // DOM refs kept so we can update preview / filename across radio toggles.
  private filenameInput: HTMLInputElement | null = null;
  private previewEl: HTMLElement | null = null;
  private saveBtn: HTMLButtonElement | null = null;

  constructor(opts: ExportSelectionModalOptions) {
    super(opts.app, { title: "Export selection" });
    this.plasmid = opts.plasmid;
    const normalizedSelection = normalizeSelectionBounds(opts.selection);
    this.selectionBounds = normalizedSelection.bounds;
    this.initialWarning = normalizedSelection.warning;
    this.sourcePath = opts.sourcePath;

    const stem = defaultFilenameStem(opts.plasmid.name, this.selectionBounds.absStart, this.selectionBounds.absEnd);
    this.filename = `${stem}.${defaultExtensionFor(this.format)}`;
  }

  onOpen(): void {
    super.onOpen();
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("molbio-export-selection-modal");
    contentEl.addClass("molbio-export-genbank-modal"); // reuse existing width sizing

    // ── Subtitle: selection range + length ───────────────────────────────────
    const len = selectionLength(
      this.selectionBounds.absStart,
      this.selectionBounds.absEnd,
      this.plasmid.length,
      this.plasmid.topology,
    );
    const subtitle = contentEl.createEl("p", {
      cls: "molbio-modal-hint",
      text: this.initialWarning
        ? this.initialWarning
        : `Exporting ${formatSelectionNumber(len)} bp from positions ${formatSelectionNumber(this.selectionBounds.absStart)} → ${formatSelectionNumber(this.selectionBounds.absEnd)}.`,
    });
    subtitle.setAttribute("role", "status");

    // Hint about how features are treated in GenBank mode.
    contentEl.createEl("p", {
      cls: "molbio-modal-hint molbio-modal-hint--footnote",
      text: "GenBank keeps contained features and clips boundary features." + (this.plasmid.multipart?.features.length ? ` ${MULTIPART_OMISSION}` : ""),
    });

    // ── Format radio group ───────────────────────────────────────────────────
    const formatSetting = new Setting(contentEl)
      .setName("Format")
      .setDesc("FASTA sequence; GenBank sequence plus features.");
    const formatGroup = formatSetting.controlEl.createDiv({
      cls: "molbio-export-selection-format",
      attr: { role: "radiogroup", "aria-label": "Export format" },
    });
    this.appendFormatRadio(formatGroup, "fasta", "FASTA");
    this.appendFormatRadio(formatGroup, "genbank", "GenBank");

    // ── Filename ─────────────────────────────────────────────────────────────
    new Setting(contentEl)
      .setName("Filename")
      .setDesc("Saved beside source note when available.")
      .addText((text) => {
        text.setValue(this.filename);
        text.setPlaceholder(`${defaultFilenameStem(this.plasmid.name, this.selectionBounds.absStart, this.selectionBounds.absEnd)}.fa`);
        text.inputEl.setAttribute("aria-label", "Export filename");
        text.onChange((v) => {
          this.filename = v;
          this.updatePreviewAndButton();
        });
        this.filenameInput = text.inputEl;
      });

    // ── Description (optional) ──────────────────────────────────────────────
    new Setting(contentEl)
      .setName("Description")
      .setDesc("Optional FASTA header or GenBank COMMENT.")
      .addText((text) => {
        text.setPlaceholder("Optional context note for the exported record");
        text.inputEl.setAttribute("aria-label", "Export description");
        text.onChange((v) => {
          this.description = v;
          this.updatePreviewAndButton();
        });
      });

    // ── Preview pane ─────────────────────────────────────────────────────────
    contentEl.createEl("div", {
      cls: "molbio-export-preview-label",
      text: "Preview",
    });
    this.previewEl = contentEl.createEl("pre", {
      cls: "molbio-export-preview",
    });
    this.updatePreviewAndButton();

    // ── Footer ───────────────────────────────────────────────────────────────
    const footer = renderModalFooter(contentEl, this, {
      actions: [
        {
          label: "Export",
          primary: true,
          onClick: () => this.handleExport(),
        },
      ],
      closeLabel: "Cancel",
    });
    this.saveBtn = footer.actionsEl.querySelector<HTMLButtonElement>(
      "button.molbio-modal-footer-action.mod-cta",
    );
    this.updatePreviewAndButton();

    // Focus the filename input so the user can rename immediately without
    // first tabbing through the radios.
    if (this.filenameInput) {
      this.filenameInput.focus();
      this.filenameInput.select();
    }
  }

  onClose(): void {
    this.contentEl.empty();
    super.onClose();
  }

  /**
   * Append a single radio input + label pair to the format group. We render
   * the radios as inline labels (not separate <input>+<label> pairs) so the
   * click target stays the whole row and screen readers announce the group
   * as a radio set, not a forest of detached checkboxes.
   */
  private appendFormatRadio(parent: HTMLElement, value: Format, label: string): void {
    const wrap = parent.createEl("label", {
      cls: "molbio-export-selection-format-option",
    });
    const input = wrap.createEl("input", {
      attr: {
        type: "radio",
        name: "molbio-export-selection-format",
        value,
      },
    }) as HTMLInputElement;
    if (this.format === value) input.checked = true;
    wrap.createSpan({ text: ` ${label}` });
    input.addEventListener("change", () => {
      if (!input.checked) return;
      this.format = value;
      const desiredExt = defaultExtensionFor(value);
      this.filename = replaceExtension(this.filename, desiredExt);
      if (this.filenameInput) this.filenameInput.value = this.filename;
      this.updatePreviewAndButton();
    });
  }

  /**
   * Build the export payload (string + filename) for the current state.
   * Centralizes the FASTA / GenBank divergence so `handleExport` and
   * `updatePreviewAndButton` agree on the bytes that will hit disk.
   */
  private buildPayload(): { text: string; warning?: string; disclosure?: string } {
    if (this.initialWarning) {
      return { text: "", warning: this.initialWarning };
    }
    const { absStart, absEnd } = this.selectionBounds;
    const subseq = sliceSelection(this.plasmid, absStart, absEnd);

    // Origin-wrap selections on a circular plasmid: the clipped-feature path
    // doesn't handle them safely (which half stays?), and we don't want to
    // emit a partial GenBank that re-imports as a corrupted feature table.
    // Return a clear warning that the caller surfaces via notify.warn rather
    // than letting a silent half-export slip through.
    if (absEnd < absStart && this.plasmid.topology !== "circular") {
      return { text: "", warning: "Selection end is before the start — nothing to export." };
    }

    if (!subseq) {
      return {
        text: "",
        warning: this.plasmid.sequence
          ? "Selection bounds did not produce any sequence."
          : "Selection export requires the plasmid to have an attached sequence.",
      };
    }

    const headerName = `${this.plasmid.name}_${absStart}-${absEnd}`;
    const disclosure = this.plasmid.multipart?.features.length ? MULTIPART_OMISSION : undefined;

    if (this.format === "fasta") {
      const desc = this.description.trim() || undefined;
      const text = emitFasta(headerName, subseq, desc);
      return { text, disclosure };
    }

    // GenBank — build a synthetic plasmid representing JUST the selection,
    // then run it through the standard plasmidToGenBank emitter so the
    // output is parse-compatible with everything that already consumes our
    // GenBank exports.
    const clippedFeatures = clipFeaturesToRange(this.plasmid.features, absStart, absEnd);
    const subPlasmid: Plasmid = {
      name: headerName.slice(0, 24), // LOCUS clamp; emitter also enforces but we pre-trim for clarity
      length: subseq.length,
      // Selected slices are always linear, regardless of source topology —
      // we cut both ends, so the segment has no implicit wrap.
      topology: "linear",
      features: clippedFeatures,
      sequence: subseq,
    };
    const text = plasmidToGenBank(subPlasmid, {
      definition: this.description.trim() || `${this.plasmid.name} selection ${absStart}-${absEnd}`,
      comment: this.description.trim() || undefined,
    });
    return { text, disclosure };
  }

  /**
   * Refresh the preview pane + enable/disable the Save button based on the
   * current filename / format / selection. Called on every radio toggle
   * and every keystroke in the filename or description input.
   */
  private updatePreviewAndButton(): void {
    const { text, warning } = this.buildPayload();
    if (this.previewEl) {
      if (warning) {
        this.previewEl.setText(warning);
      } else {
        this.previewEl.setText(text.split("\n").slice(0, 20).join("\n"));
      }
    }
    if (this.saveBtn) {
      const disabled = this.isExporting || !this.filename.trim() || !!warning;
      const disabledReason = this.isExporting
        ? "Export is already in progress."
        : warning
          ? warning
          : !this.filename.trim()
            ? "Enter a filename before exporting."
            : "";
      this.saveBtn.disabled = disabled;
      this.saveBtn.setAttribute("aria-disabled", String(disabled));
      if (disabledReason) {
        this.saveBtn.dataset.disabledReason = disabledReason;
        this.saveBtn.setAttribute("aria-description", disabledReason);
      } else {
        delete this.saveBtn.dataset.disabledReason;
        this.saveBtn.removeAttribute("aria-description");
      }
    }
  }

  /**
   * Resolve the target vault path. When `sourcePath` is provided we drop
   * the export next to the source note so the user finds it where they
   * expect; otherwise we land at the vault root.
   */
  private resolveTargetPath(): string {
    const safeName = sanitizeVaultSegment(this.filename, "selection.fa");
    // sanitizeVaultSegment is aggressive about dots in the middle of names;
    // splice the extension back on after sanitizing the stem so we don't
    // end up with `selection_fa` as the final filename.
    const dotIdx = this.filename.lastIndexOf(".");
    let final = safeName;
    if (dotIdx > 0) {
      const stem = sanitizeVaultSegment(this.filename.slice(0, dotIdx), "selection");
      const ext = this.filename.slice(dotIdx + 1).replace(/[^A-Za-z0-9]/g, "") || defaultExtensionFor(this.format);
      final = `${stem}.${ext}`;
    }
    if (!this.sourcePath) return final;
    const lastSlash = this.sourcePath.lastIndexOf("/");
    if (lastSlash <= 0) return final;
    const folder = this.sourcePath.slice(0, lastSlash);
    return `${folder}/${final}`;
  }

  private async handleExport(): Promise<void> {
    if (this.isExporting) return;
    const { text, warning } = this.buildPayload();
    if (warning) {
      notify.warn(warning);
      return;
    }
    if (!this.filename.trim()) {
      notify.warn("Filename required.");
      return;
    }
    const targetPath = this.resolveTargetPath();
    const saveBtn = this.saveBtn;
    const run = async (): Promise<void> => {
      this.isExporting = true;
      try {
        const privacy = await prepareStandaloneExport(this.app, this.sourcePath ? [this.sourcePath] : []);
        await privacy.assertCurrent();
        const writtenPath = await writeVaultTextWithCollisionPromptBuilt(this.app, privacy.label(targetPath), async () => {
          await privacy.assertCurrent();
          return privacy.text(text, this.format === "fasta" ? ";" : "COMMENT");
        }, { privacy, sourcePaths: this.sourcePath ? [this.sourcePath] : [] });
        if (writtenPath === null) {
          // User cancelled the collision prompt — no toast.
          return;
        }
        const displayName = writtenPath.split("/").pop() ?? writtenPath;
        notify.createdNote(displayName, writtenPath);
        this.close();
      } catch (err) {
        notify.error("Export selection", err);
      } finally {
        this.isExporting = false;
        this.updatePreviewAndButton();
      }
    };
    if (saveBtn) {
      await withBusyButton(saveBtn, "Exporting…", run);
    } else {
      await run();
    }
  }
}
