import { formatReadingFrameLabel } from "../plasmid/bio";
/**
 * orf-finder-modal.ts — Find and list all open reading frames (ORFs)
 * in the current plasmid.
 *
 * Shown when the user runs `MolBio: Find ORFs in current plasmid`. The
 * modal runs `findOrfsAsync()` against the plasmid's sequence (circular),
 * using the default-on WASM path with TypeScript fallback, and displays the
 * results as a scrollable list:
 *
 *   Strand  Position    Length    Frame  Protein (first 30 aa)
 *   +       123..1,234   370 aa   0      MKTAVLLSGCTAL...
 *
 * Click a row to see the full protein in a BioResultModal. A slider at
 * the top adjusts the minimum length so the user can quickly widen or
 * narrow the search.
 */

import { App, TFile, setIcon } from "obsidian";
import { notify } from "../util/notify";
import { DEFAULT_ORF_MIN_LENGTH_AA, defaultOrfFinderGeneticCode, findOrfsAsync, type Orf } from "../plasmid/bio";
import { getGeneticCode } from "../plasmid/genetic-code";
import type { Plasmid } from "../plasmid/types";
import { BioResultModal } from "./bio-result-modal";
import { insertFeatureLine, serializeFeatureLine } from "../plasmid/feature-yaml";
import { createMolBioId } from "../plasmid/identity";
import { MolBioModal } from "./molbio-modal";
// "Add all as features" lives in the shared modal footer
// (renderModalFooter); createActionButton is not used in this file.
import { renderModalFooter } from "./modal-footer-actions";

// Form labels carry no trailing colon.

export interface OrfFinderOptions {
  app: App;
  plasmid: Plasmid;
  /** The TFile backing this plasmid note — needed to persist added features. */
  file: TFile;
}

export { defaultOrfFinderGeneticCode } from "../plasmid/bio";

export function orfFinderCodeLabel(code: 1 | 11): string {
  return code === 11 ? "Bacterial, archaeal and plant plastid (table 11)" : "Standard (table 1)";
}

/** Qualifier is read by the shared CDS translator and preserved in GenBank exports. */
export function orfFinderFeatureNotes(orf: Orf): string {
  return `ORF finder · ${orfFinderCodeLabel(orf.geneticCodeTable === 11 ? 11 : 1)}\n[GenBank qualifier: ["transl_table","${orf.geneticCodeTable ?? 1}"]]`;
}

/** Start codons the scan accepts: ATG only, or every initiator of the table. */
export function orfFinderStartCodons(allowAlternativeStarts: boolean, geneticCode: 1 | 11 = 1): string[] {
  if (!allowAlternativeStarts) return ["ATG"];
  const starts = getGeneticCode(geneticCode).startCodons;
  return ["ATG", ...starts.filter((codon) => codon !== "ATG")];
}

function formatCodonList(codons: string[], conjunction: "or" | "and" = "or"): string {
  if (codons.length <= 1) return codons.join("");
  return `${codons.slice(0, -1).join(", ")} ${conjunction} ${codons[codons.length - 1]}`;
}

/** One-line hint under the title, naming the start codons in use. */
export function orfFinderScanHint(allowAlternativeStarts: boolean, geneticCode: 1 | 11 = 1): string {
  return `Scans all 6 frames for ${formatCodonList(orfFinderStartCodons(allowAlternativeStarts, geneticCode))}→stop spans you can save as CDS features.`;
}

/** Description names the initiators of the currently selected code. */
export function orfFinderAlternativeStartsDescription(geneticCode: 1 | 11 = 1): string {
  const extra = orfFinderStartCodons(true, geneticCode).filter((codon) => codon !== "ATG");
  return `Also start ORFs at ${formatCodonList(extra, "and")} (${geneticCode === 11 ? "bacterial code, table 11" : "standard code, table 1"}). Alternative starts translate to M at the start.`;
}

// Unique ids for the row icon buttons' aria-labelledby targets (matches
// primer-library-modal's nextPrimerLibraryControlId pattern; kept as a
// sibling helper rather than reusing those classes/ids across the two
// tables).
/** Residues kept in a row's Preview cell; the stylesheet cuts the line at the column's edge. */
const ORF_PREVIEW_MAX_RESIDUES = 240;

let orfFinderControlId = 0;

/** One ORF as the dialog remembers it once added. */
function addedOrfKey(orf: Orf): string {
  return `${orf.strand}:${orf.start}..${orf.end}:${orf.geneticCodeTable ?? 1}`;
}
function nextOrfFinderControlId(prefix: string): string {
  orfFinderControlId += 1;
  return `molbio-orf-finder-${prefix}-${orfFinderControlId}`;
}

export class OrfFinderModal extends MolBioModal {
  private readonly plasmid: Plasmid;
  private readonly file: TFile;
  // Default minimum ORF length is 50 aa. That covers the bulk of useful
  // research ORFs (signal peptides, small regulatory peptides, many functional
  // domains, fragmented hypothetical proteins). The user can still raise the
  // threshold via the slider.
  private minLengthAa = DEFAULT_ORF_MIN_LENGTH_AA;
  /** Accept the selected code's alternative starts. Default off. */
  private allowAlternativeStarts = false;
  private geneticCode: 1 | 11;
  private listContainer!: HTMLElement;
  private countEl!: HTMLElement;
  private currentOrfs: Orf[] = [];
  /** Tracks which ORF rows have already been added (by start..end key). */
  private readonly addedOrfs = new Set<string>();
  /** Says beside "Add all as features" how many features it will write. */
  private addAllCountEl: HTMLElement | null = null;
  /**
   * Tracks the in-flight ORF scan so closing the modal mid-scan (or starting
   * a fresh scan by moving the slider) aborts the prior request instead of
   * letting its `.then` rewrite the now-empty list container.
   */
  private abortController: AbortController | null = null;
  /**
   * "Cancel scan" button shown next to the slider while an ORF scan is in
   * flight. Mirrors the auto-annotate-modal
   * pattern — visible only during the async scan, hidden once results land.
   */
  private cancelScanBtn: HTMLButtonElement | null = null;

  constructor(opts: OrfFinderOptions) {
    super(opts.app, { title: `Find open reading frames — ${opts.plasmid.name}` });
    this.plasmid = opts.plasmid;
    this.file = opts.file;
    this.geneticCode = defaultOrfFinderGeneticCode(opts.plasmid);
  }

  onOpen(): void {
    super.onOpen();
    // viz-with-canvas preset. The ORF map + ORF row table want
    // 6 columns (strand, frame, position, length, preview, action) — needs
    // the full 1100px width to render without preview truncation.
    this.setVizCanvasSize();
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("molbio-orf-finder-modal");

    const scanHintEl = contentEl.createEl("p", {
      cls: "molbio-modal-hint molbio-modal-workflow-cue",
      text: orfFinderScanHint(this.allowAlternativeStarts, this.geneticCode),
    });

    if (!this.plasmid.sequence) {
      // Canonical empty state: icon → H3 title → muted desc → footer CTAs.
      const emptyEl = contentEl.createDiv({ cls: "molbio-modal-empty-state" });
      const iconEl = emptyEl.createDiv({ cls: "molbio-library-empty-icon" });
      setIcon(iconEl, "dna");
      emptyEl.createEl("h3", {
        text: "No sequence attached.",
        cls: "molbio-modal-empty-state-title",
      });
      const desc = emptyEl.createEl("p", { cls: "molbio-modal-empty-state-desc" });
      desc.createSpan({ text: "This plasmid has no sequence. Add a " });
      desc.createEl("code", { text: "sequence:" });
      desc.createSpan({ text: " field to the plasmid block to enable ORF finding." });

      // Parallel action buttons mirror find-replace-modal.ts
      // so first-time users have concrete next steps instead of a dead-end.
      const actions = emptyEl.createDiv({
        cls: "molbio-modal-empty-state-actions",
      });
      const openPlasmidBtn = actions.createEl("button", {
        cls: "mod-cta",
        text: "Open plasmid view",
        attr: { type: "button" },
      });
      openPlasmidBtn.addEventListener("click", () => {
        const commands = (this.app as unknown as {
          commands?: { executeCommandById?: (id: string) => boolean };
        }).commands;
        const opened =
          commands?.executeCommandById?.("molbio:open-plasmid-panel")
          ?? commands?.executeCommandById?.("open-plasmid-panel")
          ?? false;
        if (!opened) {
          notify.openFailed("plasmid panel");
          return;
        }
        this.close();
      });
      const importBtn = actions.createEl("button", {
        text: "Import GenBank",
        attr: { type: "button" },
      });
      importBtn.addEventListener("click", () => {
        const commands = (this.app as unknown as {
          commands?: { executeCommandById?: (id: string) => boolean };
        }).commands;
        const opened =
          commands?.executeCommandById?.("molbio:import-genbank")
          ?? commands?.executeCommandById?.("import-genbank")
          ?? false;
        if (!opened) {
          notify.openFailed("GenBank import");
          return;
        }
        this.close();
      });
      return;
    }

    // Min length control.
    const controls = contentEl.createDiv({ cls: "molbio-orf-controls" });
    controls.createSpan({ text: "Min length (aa)" });

    const slider = controls.createEl("input", {
      attr: {
        type: "range",
        min: "20",
        max: "500",
        step: "10",
        "aria-label": "Minimum ORF length in amino acids",
        // SR users hear "20 amino acids" instead of bare "20".
        "aria-valuetext": `${this.minLengthAa} amino acids`,
        title: "Minimum ORF length in amino acids",
      },
    });
    slider.value = String(this.minLengthAa);

    const minValueEl = controls.createSpan({
      cls: "molbio-orf-min-value",
      text: String(this.minLengthAa),
    });

    slider.addEventListener("input", () => {
      this.minLengthAa = parseInt(slider.value, 10);
      minValueEl.setText(String(this.minLengthAa));
      // keep aria-valuetext in sync.
      slider.setAttribute("aria-valuetext", `${this.minLengthAa} amino acids`);
      this.rescan();
    });

    // Cancel scan button — visible only while an ORF scan is in flight.
    // Pattern mirrors auto-annotate-modal.
    // Clicking aborts via the AbortController without closing the modal so
    // the user can re-trigger by nudging the slider.
    const cancelScanBtn = controls.createEl("button", {
      text: "Cancel scan",
      cls: "molbio-text-btn molbio-orf-cancel-btn",
      attr: { type: "button", "aria-label": "Cancel scan: Cancel ORF scan" },
    });
    cancelScanBtn.hide();
    cancelScanBtn.addEventListener("click", () => {
      this.abortController?.abort();
      cancelScanBtn.hide();
      this.countEl.setText("Scan cancelled.");
    });
    this.cancelScanBtn = cancelScanBtn;

    const codeLabel = contentEl.createEl("label", { cls: "molbio-orf-option-label" });
    codeLabel.createSpan({ text: "Genetic code" });
    const codeSelect = codeLabel.createEl("select", {
      cls: "molbio-orf-genetic-code",
      attr: { "aria-label": "Genetic code" },
    });
    for (const code of [1, 11] as const) {
      codeSelect.createEl("option", { text: orfFinderCodeLabel(code), attr: { value: String(code) } });
    }
    codeSelect.value = String(this.geneticCode);

    // Alternative start codons — off by default (ATG only). A native checkbox
    // inside its <label> is keyboard reachable and takes its accessible name
    // from the label text; the description is linked by aria-describedby.
    const altStartsRow = contentEl.createDiv({ cls: "molbio-orf-option" });
    const altStartsLabel = altStartsRow.createEl("label", { cls: "molbio-orf-option-label" });
    const altStartsHintId = nextOrfFinderControlId("alt-starts-hint");
    const altStartsCheckbox = altStartsLabel.createEl("input", {
      cls: "molbio-orf-alt-starts",
      attr: { type: "checkbox", "aria-describedby": altStartsHintId },
    });
    altStartsCheckbox.checked = this.allowAlternativeStarts;
    altStartsLabel.createSpan({ text: "Alternative start codons" });
    const altStartsHint = altStartsRow.createEl("p", {
      cls: "molbio-modal-hint molbio-orf-option-desc",
      text: orfFinderAlternativeStartsDescription(this.geneticCode),
      attr: { id: altStartsHintId },
    });
    codeSelect.addEventListener("change", () => {
      this.geneticCode = codeSelect.value === "11" ? 11 : 1;
      scanHintEl.setText(orfFinderScanHint(this.allowAlternativeStarts, this.geneticCode));
      altStartsHint.setText(orfFinderAlternativeStartsDescription(this.geneticCode));
      this.rescan();
    });
    altStartsCheckbox.addEventListener("change", () => {
      this.allowAlternativeStarts = altStartsCheckbox.checked;
      scanHintEl.setText(orfFinderScanHint(this.allowAlternativeStarts, this.geneticCode));
      this.rescan();
    });

    // Count line.
    this.countEl = contentEl.createDiv({
      cls: "molbio-orf-count",
      attr: {
        role: "status",
        "aria-live": "polite",
        "aria-atomic": "true",
      },
    });

    // Scrollable list.
    this.listContainer = contentEl.createDiv({ cls: "molbio-orf-list" });
    // Reserve vertical space so sub-100bp count rescans don't collapse the
    // modal vertically (layout shift). ~240px holds a typical list of
    // 5-10 ORFs.
    this.listContainer.addClass("molbio-orf-list-reserve");

    // Initial scan.
    this.rescan();

    // "Add all as features" sits in the shared modal footer
    // (renderModalFooter, same component the digest/Gibson modals use) alongside
    // Close, as the primary (mod-cta) action. The footer's own busy-state
    // handling covers the disabled/"Adding…" label swap.
    const { actionsEl } = renderModalFooter(contentEl, this, {
      actions: [
        {
          label: "Add all as features",
          primary: true,
          busyLabel: "Adding…",
          onClick: () => this.handleAddAll(),
        },
      ],
      closeLabel: "Close",
    });
    const row = actionsEl?.querySelector<HTMLElement>(".molbio-modal-footer-buttons");
    if (row) {
      const countId = `molbio-orf-add-all-count-${++orfFinderControlId}`;
      this.addAllCountEl = row.createDiv({ cls: "molbio-footer-reason molbio-orf-add-all-count", attr: { id: countId } });
      // It reads left of Close, and the primary button stays the row's last child.
      row.prepend(this.addAllCountEl);
      row.querySelector("button.mod-cta")?.setAttribute("aria-describedby", countId);
      this.updateAddAllCount();
    }
  }

  private updateAddAllCount(): void {
    if (!this.addAllCountEl) return;
    const total = this.currentOrfs.length;
    const pending = this.currentOrfs.filter((orf) => !this.addedOrfs.has(addedOrfKey(orf))).length;
    this.addAllCountEl.setText(
      total === 0 ? "" : pending === 0 ? "All listed ORFs are added." : `Adds ${pending} feature${pending === 1 ? "" : "s"}.`,
    );
  }

  onClose(): void {
    // Abort any in-flight ORF scan so its `.then` doesn't repaint into a
    // detached DOM after the user closes the modal.
    this.abortController?.abort();
    this.abortController = null;
    this.contentEl.empty();
    super.onClose();
  }

  private rescan(): void {
    // Cancel any earlier scan (slider drags can fire input events rapidly,
    // and the WASM path is async) before kicking off the next one.
    this.abortController?.abort();
    this.abortController = new AbortController();
    const signal = this.abortController.signal;

    // Reveal the Cancel scan button while the scan is in flight.
    // Hidden again when the scan resolves, errors, or
    // is aborted by the user.
    if (this.cancelScanBtn) this.cancelScanBtn.style.removeProperty("display");

    void findOrfsAsync(
      this.plasmid.sequence ?? "",
      {
        minLengthAa: this.minLengthAa,
        circular: this.plasmid.topology === "circular",
        allowAlternativeStarts: this.allowAlternativeStarts,
        geneticCode: this.geneticCode,
      },
      signal,
    ).then((orfs) => {
      // Modal closed or a newer scan superseded this one — bail silently.
      if (signal.aborted || !this.contentEl.isConnected) return;
      this.currentOrfs = orfs;
      this.renderList();
      if (this.cancelScanBtn) this.cancelScanBtn.hide();
    }, (err) => {
      // Aborts are expected on close / fresh scan — swallow them. Other
      // errors propagate to the unhandledrejection handler so they surface
      // in the console (matches prior behavior, which had no .catch at all).
      if (signal.aborted || (err instanceof DOMException && err.name === "AbortError")) {
        return;
      }
      // On unexpected failure hide the Cancel button (the rescan didn't
      // succeed but it isn't in flight either) before re-raising.
      if (this.cancelScanBtn && this.contentEl.isConnected) {
        this.cancelScanBtn.hide();
      }
      throw err;
    });
  }

  private renderList(): void {
    this.listContainer.empty();
    this.updateAddAllCount();

    const n = this.currentOrfs.length;
    this.countEl.setText(
      `${n} ORF${n === 1 ? "" : "s"} ≥ ${this.minLengthAa} aa · ${orfFinderCodeLabel(this.geneticCode)}`,
    );

    if (n === 0) {
      // Interpolate the actual min-length threshold
      // so the user sees their current filter quoted back, and (since
      // the scanner always sweeps both strands) hint at the topology
      // when relevant (no wrap-around CDS on linear sequences).
      const isLinear = this.plasmid.topology !== "circular";
      this.listContainer.createDiv({
        cls: "molbio-orf-empty",
        text:
          `No ORFs ≥ ${this.minLengthAa} aa on either strand.`
          + ` Try lowering the minimum length${isLinear ? ", verifying the sequence has CDS regions" : ", or verify the sequence has CDS regions"}.`,
      });
      return;
    }

    // Sort by length descending so the biggest ORFs show first.
    const sorted = [...this.currentOrfs].sort((a, b) => b.lengthAa - a.lengthAa);

    // Header row.
    // Columns: STRAND | FRAME | POSITION | LENGTH (aa) |
    // PREVIEW | ACTION, the order users scan. Header labels are spelled out
    // rather than truncated ("Str" / "F" / "aa").
    const header = this.listContainer.createDiv({
      cls: "molbio-orf-row molbio-orf-row--header",
    });
    header.createSpan({ cls: "molbio-orf-strand", text: "Strand" });
    header.createSpan({ cls: "molbio-orf-frame", text: "Frame" });
    header.createSpan({ cls: "molbio-orf-range", text: "Position" });
    header.createSpan({ cls: "molbio-orf-length", text: "Length (aa)" });
    header.createSpan({ cls: "molbio-orf-preview", text: "Preview" });
    header.createSpan({ cls: "molbio-orf-actions", text: "Actions" });

    for (const orf of sorted) {
      const row = this.listContainer.createDiv({ cls: "molbio-orf-row" });
      row.createSpan({
        cls: "molbio-orf-strand",
        text: orf.strand === 1 ? "+" : "−",
      });
      row.createSpan({
        cls: "molbio-orf-frame",
        text: formatReadingFrameLabel(orf.strand, orf.frame),
      });
      row.createSpan({
        cls: "molbio-orf-range",
        text: `${orf.start.toLocaleString()}..${orf.end.toLocaleString()}`,
      });
      row.createSpan({
        cls: "molbio-orf-length",
        text: orf.lengthAa.toLocaleString(),
      });
      // The cell holds as many residues as fit the column: the stylesheet
      // cuts the single line with an ellipsis where the column ends, so a
      // wide dialog shows more of the protein than a narrow one. Only a very
      // long protein is cut here, to keep the row's text small. The full
      // protein stays on data-full-text (same convention as the primer-library
      // table's name/sequence/purpose cells) and behind "View protein".
      row.createSpan({
        cls: "molbio-orf-preview",
        text:
          orf.protein.length > ORF_PREVIEW_MAX_RESIDUES
            ? orf.protein.slice(0, ORF_PREVIEW_MAX_RESIDUES) + "…"
            : orf.protein,
        attr: { "data-full-text": orf.protein },
      });

      // The row actions ("View protein" / "Add feature") are 24px icon buttons
      // (eye / plus) using aria-labelledby + a .molbio-sr-only label, so they fit
      // the 72px actions column at real modal widths; this mirrors the
      // primer-library-modal renderPrimerRow pattern (sibling classes here, not
      // reused). "Add feature" stops propagation so
      // clicking it doesn't open the protein BioResultModal.
      const orfKey = addedOrfKey(orf);
      const actionsCell = row.createSpan({ cls: "molbio-orf-actions" });

      const viewBtn = actionsCell.createEl("button", {
        cls: "molbio-orf-icon-btn",
        attr: { type: "button" },
      });
      setIcon(viewBtn, "eye");
      const viewLabelId = nextOrfFinderControlId("view-label");
      viewBtn.setAttribute("aria-labelledby", viewLabelId);
      viewBtn.createSpan({
        cls: "molbio-sr-only",
        text: `View protein for ORF ${orf.start} to ${orf.end}`,
        attr: { id: viewLabelId },
      });
      viewBtn.addEventListener("click", () => {
        new BioResultModal({
          app: this.app,
          sourcePaths: [this.file.path],
          title: `ORF ${orf.start}..${orf.end}`,
          subtitle: `${orf.strand === 1 ? "+" : "−"} strand · frame ${formatReadingFrameLabel(orf.strand, orf.frame)} · ${orf.lengthAa} aa · ${orfFinderCodeLabel(orf.geneticCodeTable === 11 ? 11 : 1)}`,
          content: orf.protein,
          groupEvery: 10,
        }).open();
      });

      const added = this.addedOrfs.has(orfKey);
      const addBtn = actionsCell.createEl("button", {
        cls: `molbio-orf-icon-btn${added ? " molbio-orf-icon-btn--added" : ""}`,
        attr: { type: "button" },
      });
      // Icon lives in its own child span so later state changes (adding →
      // added) can re-run setIcon on just the icon without wiping out the
      // aria-labelledby label span below (setIcon() empties its target).
      const addIconEl = addBtn.createSpan({ cls: "molbio-orf-icon-btn-icon" });
      setIcon(addIconEl, added ? "check" : "plus");
      const addLabelId = nextOrfFinderControlId("add-label");
      addBtn.setAttribute("aria-labelledby", addLabelId);
      const addLabelEl = addBtn.createSpan({
        cls: "molbio-sr-only",
        text: added
          ? `Added ORF ${orf.start} to ${orf.end} as CDS feature`
          : `Add ORF ${orf.start} to ${orf.end} as CDS feature`,
        attr: { id: addLabelId },
      });
      if (added) {
        addBtn.disabled = true;
      }
      addBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        void this.handleAddFeature(orf, addBtn, addIconEl, addLabelEl);
      });
    }
  }

  /** Returns a unique "ORF_N" name for the Nth new ORF feature added. */
  private nextOrfName(): string {
    // Count how many ORF features already exist in the plasmid.
    const existing = (this.plasmid.features ?? []).filter((f) =>
      /^ORF(_\d+)?$/.test(f.name),
    ).length;
    const total = existing + this.addedOrfs.size + 1;
    return total === 1 ? "ORF" : `ORF_${total}`;
  }

  // btn is an icon-only button (setIcon
  // swaps its icon child) with a separate aria-labelledby label span
  // (iconEl / labelEl) instead of textContent/aria-label on the button
  // itself, so the pending/added states update those two children directly
  // rather than clobbering the button's own markup.
  private async handleAddFeature(
    orf: Orf,
    btn: HTMLButtonElement,
    iconEl: HTMLElement,
    labelEl: HTMLElement,
  ): Promise<void> {
    const orfKey = addedOrfKey(orf);
    if (this.addedOrfs.has(orfKey)) return;

    // Compute the ORF name BEFORE we mark the orf added so the numbering
    // (which uses `this.addedOrfs.size + 1`) stays correct.
    const name = this.nextOrfName();

    // Guard against double-click races. The `addedOrfs.has` check
    // alone isn't enough because the Set is only populated after
    // vault.process resolves (50-200ms window). Disable + mark up-front, then
    // roll back on error so the user can retry.
    const originalLabelText = labelEl.textContent
      ?? `Add ORF ${orf.start} to ${orf.end} as CDS feature`;
    btn.disabled = true;
    setIcon(iconEl, "loader-2");
    labelEl.setText(`Adding ORF ${orf.start} to ${orf.end} as CDS feature`);
    this.addedOrfs.add(orfKey);
    // Add all skips this row from now on, so the count drops before the write settles.
    this.updateAddAllCount();

    const strandGlyph = orf.strand === -1 ? "-" : "+";

    const newLine = serializeFeatureLine({
      id: createMolBioId("mbf"),
      name,
      start: orf.start,
      end: orf.end,
      strand: strandGlyph,
      type: "CDS",
      notes: orfFinderFeatureNotes(orf),
    });

    try {
      await this.app.vault.process(this.file, (src) =>
        insertFeatureLine(src, newLine),
      );
      setIcon(iconEl, "check");
      labelEl.setText(`Added ORF ${orf.start} to ${orf.end} as CDS feature`);
      btn.addClass("molbio-orf-icon-btn--added");
      notify.ok(`Added ORF as feature: ${name}`);
      this.updateAddAllCount();
    } catch (err) {
      // Roll back so the user can retry.
      this.addedOrfs.delete(orfKey);
      btn.disabled = false;
      setIcon(iconEl, "plus");
      labelEl.setText(originalLabelText);
      notify.error("Failed to add feature", err);
      this.updateAddAllCount();
    }
  }

  // Takes no button param: this is wired as a renderModalFooter action,
  // which owns the disabled/aria-busy/"Adding…" label lifecycle around the
  // onClick promise.
  private async handleAddAll(): Promise<void> {
    const sorted = [...this.currentOrfs].sort((a, b) => b.lengthAa - a.lengthAa);
    const pending = sorted.filter(
      (orf) => !this.addedOrfs.has(addedOrfKey(orf)),
    );

    if (pending.length === 0) {
      notify.warn("All ORFs have already been added.");
      return;
    }

    let added = 0;
    for (const orf of pending) {
      const orfKey = addedOrfKey(orf);
      if (this.addedOrfs.has(orfKey)) continue;
      const name = this.nextOrfName();
      const strandGlyph = orf.strand === -1 ? "-" : "+";
      const newLine = serializeFeatureLine({
        id: createMolBioId("mbf"),
        name,
        start: orf.start,
        end: orf.end,
        strand: strandGlyph,
        type: "CDS",
        notes: orfFinderFeatureNotes(orf),
      });
      try {
        await this.app.vault.process(this.file, (src) =>
          insertFeatureLine(src, newLine),
        );
        this.addedOrfs.add(orfKey);
        added++;
      } catch {
        // Continue with remaining ORFs even if one fails.
      }
    }

    // Re-render so all buttons reflect their new state.
    this.renderList();

    notify.ok(`Added ${added} ORF${added === 1 ? "" : "s"} as features.`);
  }
}
