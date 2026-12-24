import { copyStandaloneExport } from "../standalone-export-privacy";
// @ts-expect-error TS5097 -- direct Node test imports use the explicit TypeScript path.
import { localDate } from "../util/local-date.ts";
/**
 * sdm-modal.ts — Site-Directed Mutagenesis (SDM) primer design modal.
 *
 * Opens from the "Design SDM primers" command. Provides a three-tab UI for
 * complementary-primer mutagenesis:
 *   - Point mutation: single base substitution
 *   - Insertion: 1-20 bp inserted after a given position
 *   - Deletion: inclusive 1-based bp range removed
 *
 * After primer design, the user can:
 *   - Save primers as primer_bind features to the plasmid map
 *   - Create the mutant plasmid from the reviewed template
 *
 * Pattern follows primer-design-modal.ts and digest-modal.ts.
 */

import { App, TFile } from "obsidian";
import type { Feature, Plasmid } from "../plasmid/types";
import { applySdmMutation, designSdmPrimers, type SdmMode, type SdmPrimerResult } from "../plasmid/sdm";
import { cdsResiduePosition, planCdsMutation, readCdsCodons, type CdsMutationPlan } from "../plasmid/sdm-codon";
import { gcContent, reverseComplement } from "../plasmid/bio";
import { tmNearestNeighbor } from "../plasmid/primer";
import { readCdsFrameQualifiers } from "../plasmid/genbank-qualifier-notes";
import { genBankPartialEnds, unsupportedGenBankCdsQualifier } from "../plasmid/genbank-qualifiers";
import { computeTemplateBasesRevision } from "../result-source-revision";
import { extractFirstPlasmidBlock } from "../vault-utils";
import { parsePlasmidBlock } from "../plasmid/parse";
import { insertFeatureLine } from "../plasmid/feature-yaml";
import { MolBioModal } from "./molbio-modal";
import { sdmErrorWords } from "./sdm-error-words";
import { SaveToLibraryDialog, type PrimerSaveSource } from "./primer-library-modal";
import { afterFirstPaint } from "./modal-utils";
import { notify } from "../util/notify";
import { renderModalFooter } from "./modal-footer-actions";
import { assertVaultPlasmidSourceCurrent, captureVaultPlasmidSource, createGeneratedOutputFile, VaultPlasmidSourceChangedError, type VaultPlasmidSourceSnapshot } from "./cloning-workflow-safety";
import { buildCloningProductNote, cloningProductNamingOptions, openCloningProduct } from "./native-cloning-save";
import { logActivity } from "./activity-log";
import { outputIdentityName } from "../vault-names";
import { dispatchSelectionHandoff } from "./workbench-actions";
import {
  cancelAndClearDraft,
  createFormDraft,
  debouncedSave,
  formatDraftAge,
  type DebouncedDraftWriter,
  type FormDraftLoadResult,
  type FormDraftStorage,
} from "../util/form-draft";

/** Drafts are latest-wins (see `createFormDraft`): the draft notice says so. */
const DRAFT_REPLACED_NOTE = "New work replaces this draft.";

// Form labels carry no trailing colon.

// ────────────────────────────────────────────────────────────────────────────
// SDM draft persistence (TransientFormDraft)
// ────────────────────────────────────────────────────────────────────────────

/**
 * Snapshot of the SDM wizard form persisted to localStorage on every
 * input change. Restored from the "Restore previous SDM setup?" banner
 * when the user re-opens the modal for the same plasmid. Cleared on a
 * successful Save primers to map action.
 */
interface SdmFormDraftState {
  version: 1;
  activeTab: TabKind;
  pointPosition: number;
  pointNewBase: "A" | "C" | "G" | "T" | "";
  /** Which point-mutation form was open; older drafts have none. */
  pointMode?: PointMode;
  cdsFeatureIndex?: number;
  codonResidue?: number;
  codonChange?: string;
  insertPosition: number;
  insertSequence: string;
  deleteStart: number;
  deleteEnd: number;
}

/** Per-plasmid draft slot. Coordinates and primer designs are intrinsically
 *  tied to one plasmid, so a per-source-file key keeps slots scoped. */
function sdmDraftKeyForPlasmid(filePath: string): string {
  return `molbio.draft.sdm.${filePath || "__no_template__"}`;
}

// ────────────────────────────────────────────────────────────────────────────
// Types
// ────────────────────────────────────────────────────────────────────────────

export interface SdmModalOptions {
  app: App;
  plasmid: Plasmid;
  file: TFile;
  selection?: { absStart: number; absEnd: number };
}

type TabKind = "point" | "insert" | "delete";
/** The two point-mutation forms: one base by position, or a codon / amino acid inside a CDS. They never mix. */
type PointMode = "base" | "codon";

/** Bases shown on each side of an edit, and the longest insertion or deletion the designer accepts. */
const WINDOW_BP = 15;
const MAX_EDIT_BP = 20;

/** Bases a..b (1-based, inclusive): a circular template wraps its origin, a linear one stops at its ends. */
function basesAt(plasmid: Plasmid, a: number, b: number): string {
  const seq = plasmid.sequence?.toUpperCase() ?? "";
  const n = seq.length;
  let out = "";
  for (let i = a; i <= b; i++) {
    const j = plasmid.topology === "circular" ? ((i - 1) % n + n) % n : i - 1;
    if (j >= 0 && j < n) out += seq[j];
  }
  return out;
}

/** The stranded CDS that holds this base, if any. */
function cdsAt(plasmid: Plasmid, position: number): Feature | undefined {
  return plasmid.features.find((f) => f.type.toUpperCase() === "CDS" && f.strand !== 0 && f.start <= position && position <= f.end);
}

interface SdmProteinWindow {
  cds: string;
  before: string;
  mark: string;
  after: string;
}

function proteinWindow(
  readCodon: ReturnType<typeof readCdsCodons>, cds: Feature, residue: number, newCodon?: string,
): SdmProteinWindow {
  const { codon, aminoAcid } = readCodon(residue);
  const around = (from: number, to: number): string => {
    let out = "";
    for (let r = Math.max(1, from); r <= to; r++) {
      try {
        const neighbor = readCodon(r);
        out += neighbor.aminoAcid(neighbor.codon);
      } catch { break; } // Past the end of the CDS.
    }
    return out;
  };
  const mark = `${aminoAcid(codon)}${residue}${newCodon ? aminoAcid(newCodon) : ""}`;
  return { cds: cds.name, before: around(residue - 4, residue - 1), mark, after: around(residue + 1, residue + 4) };
}

/** Amino acids around a single-base substitution in the genomic sequence. */
function proteinNear(plasmid: Plasmid, position: number, newBase = ""): SdmProteinWindow | null {
  const cds = cdsAt(plasmid, position);
  if (!cds) return null;
  try {
    const frame = Number(readCdsFrameQualifiers(cds.notes).get("codon_start") ?? 1);
    const forward = cds.strand === 1;
    const residue = Math.floor(((forward ? position - cds.start : cds.end - position) - (frame - 1)) / 3) + 1;
    if (residue < 1) return null;
    const readCodon = readCdsCodons(plasmid, cds);
    const { position: start, codon } = readCodon(residue);
    const at = forward ? position - start : start + 2 - position;
    const base = forward ? newBase : reverseComplement(newBase);
    const replacement = base ? codon.slice(0, at) + base + codon.slice(at + 1) : undefined;
    return proteinWindow(readCodon, cds, residue, replacement);
  } catch { return null; }
}

/** Draw the bases around an edit as one line, the changed stretch marked, and the protein under it inside a CDS. */
function paintWindow(host: HTMLElement, plasmid: Plasmid, from: number, to: number, markText: string, protein: SdmProteinWindow | null, deleted = false): void {
  host.empty();
  const dna = host.createEl("code", { cls: "molbio-sdm-window-dna" });
  dna.createSpan({ text: basesAt(plasmid, from - WINDOW_BP, from - 1) });
  dna.createEl("mark", { cls: deleted ? "molbio-sdm-mutated is-deleted" : "molbio-sdm-mutated", text: markText });
  dna.createSpan({ text: basesAt(plasmid, to + 1, to + WINDOW_BP) });
  if (!protein) return;
  const aa = host.createEl("code", { cls: "molbio-sdm-window-protein" });
  aa.createSpan({ cls: "molbio-sdm-window-label", text: protein.cds });
  aa.createSpan({ text: protein.before });
  aa.createEl("mark", { cls: "molbio-sdm-mutated", text: protein.mark });
  aa.createSpan({ text: protein.after });
}

/** Two live lines under a panel's inputs: what the edit does, and what is wrong with it. */
function liveLines(panel: HTMLElement): (status: string, problem?: string) => void {
  const status = panel.createEl("p", { cls: "molbio-sdm-live", attr: { "aria-live": "polite" } });
  const problem = panel.createEl("p", { cls: "molbio-sdm-live molbio-sdm-live--warn", attr: { "aria-live": "polite" } });
  return (s, p = "") => { status.textContent = s; problem.textContent = p; };
}

/** A length that is not a multiple of 3 inside a CDS shifts the reading frame. */
function frameshiftNote(plasmid: Plasmid, position: number, bp: number): string {
  const cds = bp % 3 !== 0 ? cdsAt(plasmid, position) : undefined;
  return cds ? `${bp} bp is not a multiple of 3 — frameshift in ${cds.name}.` : "";
}

// ────────────────────────────────────────────────────────────────────────────
// SdmModal
// ────────────────────────────────────────────────────────────────────────────

export class SdmModal extends MolBioModal {
  private plasmid: Plasmid;
  private readonly sourceFile: TFile;
  private templateRevision: ReturnType<typeof computeTemplateBasesRevision>;
  private previewSource?: VaultPlasmidSourceSnapshot;
  private designGeneration = 0;
  private templateNotice = "";

  // Tab state
  private activeTab: TabKind = "point";

  // Point form state
  private pointMode: PointMode = "base";
  private pointPosition = 1;
  /** Empty when a CDS change cleared it: the form then asks for a base instead of choosing one for the person. */
  private pointNewBase: "A" | "C" | "G" | "T" | "" = "A";
  private cdsFeatureIndex = -1;
  /** Where the chosen CDS was when it was chosen: a codon change is refused if the note moved it since. */
  private cdsAtChoice: { start: number; end: number; strand: number } | null = null;
  private codonResidue = 1;
  private codonChange = "";
  private savingPrimers = false;
  private savePrimersButton?: HTMLButtonElement;
  private lastCodonPlan: CdsMutationPlan | null = null;
  private lastCodonFeature: Readonly<Feature> | null = null;

  // Insertion form state
  private insertPosition = 1;
  private insertSequence = "";

  // Deletion form state
  private deleteStart = 1;
  private deleteEnd = 3;

  // UI refs
  private tabPanels: Map<TabKind, HTMLElement> = new Map();
  private tabButtons: Map<TabKind, HTMLButtonElement> = new Map();
  private errorEl!: HTMLElement;
  private resultEl!: HTMLElement;
  private lastResult: SdmPrimerResult | null = null;
  /** The footer's Design primers button: primary until results put "Create mutant plasmid" first. */
  private designBtn: HTMLButtonElement | null = null;
  private designShortcutRegistered = false;
  /** A name typed for the mutant plasmid; empty keeps the generated one. */
  private mutantName = "";

  // ── TransientFormDraft state ────────────────────────────────────────────
  private readonly draftStorage: FormDraftStorage<SdmFormDraftState>;
  private readonly draftWriter: DebouncedDraftWriter<SdmFormDraftState>;
  private restoreBannerEl: HTMLElement | null = null;

  constructor(opts: SdmModalOptions) {
    super(opts.app, { title: `Site-directed mutagenesis primers — ${opts.plasmid.name}` });
    this.plasmid = { ...opts.plasmid, features: opts.plasmid.features.map((feature) => ({ ...feature })) };
    this.templateRevision = computeTemplateBasesRevision(this.plasmid);
    this.sourceFile = opts.file;
    this.initializeDefaultMutationTargets(opts.selection);
    // TransientFormDraft — keyed per source file so primer coordinates
    // stay associated with the plasmid they were designed for.
    this.draftStorage = createFormDraft<SdmFormDraftState>(this.app, {
      key: sdmDraftKeyForPlasmid(this.sourceFile.path),
      expectedVersion: 1,
    });
    this.draftWriter = debouncedSave(this.draftStorage, 400);
  }

  /** Snapshot the current form values into a draft payload. */
  private getCurrentDraftState(): SdmFormDraftState {
    return {
      version: 1,
      activeTab: this.activeTab,
      pointPosition: this.pointPosition,
      pointNewBase: this.pointNewBase,
      pointMode: this.pointModeNow(),
      cdsFeatureIndex: this.cdsFeatureIndex,
      codonResidue: this.codonResidue,
      codonChange: this.codonChange,
      insertPosition: this.insertPosition,
      insertSequence: this.insertSequence,
      deleteStart: this.deleteStart,
      deleteEnd: this.deleteEnd,
    };
  }

  /** Push the current form snapshot through the debounced writer. */
  private scheduleDraftSave(): void {
    this.designGeneration++;
    this.clearResult();
    this.draftWriter(this.getCurrentDraftState());
  }

  private clearDraftState(): void {
    cancelAndClearDraft(this.draftStorage, this.draftWriter);
  }

  /** The open point form. A chosen CDS with a typed change means the codon form where nothing says otherwise. */
  private pointModeNow(): PointMode {
    return (this.pointMode) ?? (this.cdsFeatureIndex >= 0 && this.codonChange ? "codon" : "base");
  }

  private initializeDefaultMutationTargets(selection?: { absStart: number; absEnd: number }): void {
    const sequence = this.plasmid.sequence?.toUpperCase() ?? "";
    const seqLen = sequence.length;
    if (seqLen <= 0) return;

    const selectedStart = selection?.absStart;
    const safePosition = Math.min(seqLen, Math.max(1,
      selectedStart !== undefined && Number.isFinite(selectedStart) ? Math.floor(selectedStart) : 1));
    this.pointPosition = safePosition;
    this.insertPosition = safePosition;
    this.deleteStart = safePosition;
    this.deleteEnd = selection && Number.isFinite(selection.absEnd)
      ? Math.min(seqLen, Math.max(1, Math.floor(selection.absEnd)))
      : Math.min(seqLen, safePosition + 2);

    const currentBase = sequence[safePosition - 1];
    this.pointNewBase = currentBase === "A" ? "C" : "A";
  }

  onOpen(): void {
    super.onOpen();
    this.renderBody();
  }

  /** Paint the dialog's content. A restored draft re-runs this; the shell's `onOpen()` runs once. */
  private renderBody(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("molbio-sdm-modal");

    contentEl.createEl("p", {
      cls: "molbio-modal-hint molbio-modal-workflow-cue molbio-sr-only",
      text: "Design primers for site-directed mutagenesis — point mutations, insertions, or deletions at a specific position.",
    });

    // ── No-sequence guard ──────────────────────────────────────────────────
    if (!this.plasmid.sequence) {
      contentEl.createEl("p", {
        cls: "molbio-modal-hint",
        text: `${this.plasmid.name} has no sequence yet. Add one to design mutagenesis primers.`,
      });
      const foot = contentEl.createDiv({ cls: "molbio-sdm-footer" });
      renderModalFooter(foot, this, {
        actions: [{ label: "Add sequence…", primary: true, onClick: () => this.openAddSequenceForNote() }],
        closeLabel: "Close",
      });
      return;
    }

    // TransientFormDraft — render banner BEFORE painting panels so the
    // form opens with DEFAULTS and the user explicitly chooses whether
    // to recover. Restore (inside the banner) applies the draft + clears
    // the slot + re-paints; Discard just clears the slot and removes the
    // banner. This avoids the "apply-then-ask" anti-pattern where the
    // form silently appears with restored values and the banner asks a
    // question the user has effectively already answered.
    const meta = this.draftStorage.loadWithMeta();
    this.maybeRenderRestoreBanner(contentEl, meta);

    this.buildTabs(contentEl);

    // Inline error display (above results)
    this.errorEl = contentEl.createDiv({ cls: "molbio-sdm-error", attr: { role: "alert" } });
    this.errorEl.hide();

    // Results area
    // data-populated starts unset (falsy), so the empty results region draws
    // no separator/spacing before there is anything to separate; see
    // renderResult()/clearResult() below and the matching CSS in styles.css.
    this.resultEl = contentEl.createDiv({ cls: "molbio-sdm-results" });
    this.switchTab(this.activeTab, false);

    // Design keeps its shortcut when the results move the primary styling to Create.
    const footer = contentEl.createDiv({ cls: "molbio-sdm-footer" });
    const { actionsEl, closeBtn } = renderModalFooter(footer, this, {
      actions: [{ label: "Design primers", onClick: () => this.runDesign() }],
      closeLabel: "Close",
    });
    this.designBtn = actionsEl.querySelector<HTMLButtonElement>('[data-footer-slot="secondary"]')!;
    this.designBtn.dataset.footerSlot = "primary";
    this.designBtn.classList.add("mod-cta");
    closeBtn.after(this.designBtn);
    if (!this.designShortcutRegistered) {
      this.designShortcutRegistered = true;
      this.scope.register(["Mod"], "Enter", () => {
        if (!this.designBtn?.isConnected) return;
        this.designBtn.click();
        return false;
      });
    }
  }

  /** Hand off to Add sequence for this note; once bases are saved, reopen on them. */
  private openAddSequenceForNote(): void {
    this.openAddSequence(this.sourceFile, () => { void this.reopenWithSequence(); });
  }

  private async reopenWithSequence(): Promise<void> {
    try {
      const block = extractFirstPlasmidBlock(await this.app.vault.read(this.sourceFile));
      const parsed = block ? parsePlasmidBlock(block) : null;
      if (parsed?.ok && parsed.plasmid.sequence) {
        new SdmModal({ app: this.app, plasmid: parsed.plasmid, file: this.sourceFile }).open();
        return;
      }
    } catch { /* fall through to the notice */ }
    notify.warn("Sequence added. Open Site-directed mutagenesis again to design primers.");
  }

  /** Copy persisted draft values into the modal's form fields. */
  private applyDraftToFields(draft: SdmFormDraftState): void {
    this.activeTab = draft.activeTab;
    this.pointPosition = draft.pointPosition;
    this.pointNewBase = draft.pointNewBase;
    // Only a CDS that is still in the note comes back; the note may have lost it since the draft was saved.
    const cds = this.plasmid.features[draft.cdsFeatureIndex ?? -1];
    this.cdsFeatureIndex = cds?.type.toUpperCase() === "CDS" && cds.strand !== 0 ? draft.cdsFeatureIndex! : -1;
    this.cdsAtChoice = null;
    this.codonResidue = draft.codonResidue ?? 1;
    this.codonChange = draft.codonChange ?? "";
    this.pointMode = draft.pointMode ?? (this.cdsFeatureIndex >= 0 && this.codonChange ? "codon" : "base");
    this.insertPosition = draft.insertPosition;
    this.insertSequence = draft.insertSequence;
    this.deleteStart = draft.deleteStart;
    this.deleteEnd = draft.deleteEnd;
  }

  /**
   * Render the "Restore previous SDM setup?" banner above the tab bar
   * when the draft carries values that differ from the initialized
   * defaults — i.e. there's something worth recovering. Mirrors the
   * Strategy Canvas / PCR / Gibson restore-banner pattern.
   */
  private maybeRenderRestoreBanner(parent: HTMLElement, meta: FormDraftLoadResult<SdmFormDraftState> | null): void {
    if (!meta) return;
    const { state: draft, ageMs } = meta;
    // Suppress when the draft only repeats the form as it opens now (the default targets, no edits).
    // Any other change counts, point changes included: a different position or base, or a chosen CDS.
    const hasContent =
      draft.insertSequence.trim().length > 0
      || Boolean(draft.codonChange?.trim())
      || draft.activeTab !== "point"
      || (draft.cdsFeatureIndex ?? -1) >= 0
      || draft.pointNewBase !== this.pointNewBase
      || draft.pointPosition !== this.pointPosition
      || draft.insertPosition !== this.insertPosition
      || draft.deleteStart !== this.deleteStart
      || draft.deleteEnd !== this.deleteEnd;
    if (!hasContent) {
      this.clearDraftState();
      return;
    }

    this.dismissRestoreBanner();
    const banner = parent.createDiv({
      cls: "molbio-strategy-restore-banner",
      attr: {
        role: "region",
        "aria-label": "Restore previous SDM setup",
      },
    });
    this.restoreBannerEl = banner;
    const messageRow = banner.createDiv({
      cls: "molbio-strategy-restore-banner-message",
    });
    messageRow.createSpan({
      cls: "molbio-strategy-restore-banner-title",
      // Surface draft age so a 30-second-old draft
      // reads differently from a 6-day-old one. formatDraftAge ms→string.
      text: `Restore previous SDM setup (saved ${formatDraftAge(ageMs)})? `,
    });
    const summaryParts: string[] = [`tab: ${draft.activeTab}`];
    if (draft.activeTab === "point") {
      const cdsName = this.plasmid.features[draft.cdsFeatureIndex ?? -1]?.name;
      if (draft.pointMode === "codon" && cdsName) summaryParts.push(cdsName, draft.codonChange?.trim() || "no change typed");
      else summaryParts.push(draft.pointNewBase ? `pos ${draft.pointPosition}→${draft.pointNewBase}` : `pos ${draft.pointPosition}, new base not chosen`);
    } else if (draft.activeTab === "insert") {
      summaryParts.push(`after ${draft.insertPosition}`);
      if (draft.insertSequence.trim()) summaryParts.push(`${draft.insertSequence.trim().length} bp insertion`);
    } else {
      summaryParts.push(`${draft.deleteStart}..${draft.deleteEnd}`);
    }
    messageRow.createSpan({
      cls: "molbio-strategy-restore-banner-summary",
      text: `${summaryParts.join(", ")}. ${DRAFT_REPLACED_NOTE}`,
    });

    const actions = banner.createDiv({
      cls: "molbio-strategy-restore-banner-actions",
      attr: {
        role: "group",
        "aria-label": "Restore previous SDM setup actions",
      },
    });

    const restoreBtn = actions.createEl("button", {
      text: "Restore",
      cls: "molbio-strategy-restore-banner-btn molbio-strategy-restore-banner-btn-primary",
      attr: { type: "button" },
    });
    restoreBtn.addEventListener("click", () => {
      // Apply persisted values, clear the slot, and re-paint so the
      // panels render with the restored numbers / sequence. The slot is
      // cleared first so the repaint doesn't re-offer the
      // banner.
      this.applyDraftToFields(draft);
      this.clearDraftState();
      this.dismissRestoreBanner();
      this.renderBody();
      // Opening saves nothing, so keep the restored setup as the draft until it is used or discarded.
      this.scheduleDraftSave();
      this.focusAfterDraftChoice();
    });

    const discardBtn = actions.createEl("button", {
      text: "Discard",
      cls: "molbio-strategy-restore-banner-btn",
      attr: { type: "button" },
    });
    discardBtn.addEventListener("click", () => {
      // The form is already painted with defaults — just clear the slot
      // and remove the banner. No re-paint needed.
      this.clearDraftState();
      this.dismissRestoreBanner();
      this.focusAfterDraftChoice();
    });
  }

  /**
   * Restore and Discard remove the button that held focus: the first field of the shown tab takes it.
   * Restore re-runs onOpen, whose own host-focus step runs first, so this uses the initial-focus step,
   * which takes focus from the dialog frame as well as from the page body.
   */
  private focusAfterDraftChoice(): void {
    const fields = this.tabPanels.get(this.activeTab)?.querySelectorAll<HTMLElement>("input:not(:disabled), select:not(:disabled), textarea:not(:disabled)");
    this.focusInitialControl(Array.from(fields ?? []).find((field) => !field.closest("[hidden]")));
  }

  /** Remove the restore banner if present. */
  private dismissRestoreBanner(): void {
    this.restoreBannerEl?.remove();
    this.restoreBannerEl = null;
  }

  onClose(): void {
    this.designGeneration++;
    this.draftWriter.flush();
    this.contentEl.empty();
    this.tabPanels.clear();
    this.tabButtons.clear();
    super.onClose();
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Tab builder
  // ──────────────────────────────────────────────────────────────────────────

  private buildTabs(parent: HTMLElement): void {
    // molbio-modal-segmented is the shared segmented-control track class
    // (styles.css), same recipe as the Gateway BP/LR toggle;
    // molbio-sdm-tab-bar is kept for the focus-visible selector list.
    const tabBar = parent.createDiv({ cls: "molbio-sdm-tab-bar molbio-modal-segmented" });
    tabBar.setAttribute("role", "tablist");
    tabBar.setAttribute("aria-label", "Mutation mode");
    const panelContainer = parent.createDiv({ cls: "molbio-sdm-panel-container" });

    const tabs: { kind: TabKind; label: string }[] = [
      { kind: "point", label: "Point mutation" },
      { kind: "insert", label: "Insertion" },
      { kind: "delete", label: "Deletion" },
    ];

    for (const { kind, label } of tabs) {
      const panelId = `molbio-sdm-panel-${kind}`;
      const tabId = `molbio-sdm-tab-${kind}`;
      const btn = tabBar.createEl("button", {
        cls: "molbio-sdm-tab-btn molbio-modal-segmented-btn",
        text: label,
        attr: {
          role: "tab",
          id: tabId,
          "aria-controls": panelId,
          "aria-selected": "false",
          tabindex: "-1",
          type: "button",
        },
      });
      this.tabButtons.set(kind, btn);

      const panel = panelContainer.createDiv({ cls: "molbio-sdm-panel" });
      panel.setAttribute("role", "tabpanel");
      panel.setAttribute("id", panelId);
      panel.setAttribute("aria-labelledby", tabId);
      panel.hide();
      this.tabPanels.set(kind, panel);

      btn.addEventListener("click", () => this.switchTab(kind));
      btn.addEventListener("keydown", (ev) => {
        if (ev.key === "ArrowLeft" || ev.key === "ArrowRight") {
          ev.preventDefault();
          const order: TabKind[] = ["point", "insert", "delete"];
          const idx = order.indexOf(kind);
          const next = ev.key === "ArrowRight"
            ? order[(idx + 1) % order.length]
            : order[(idx + order.length - 1) % order.length];
          this.switchTab(next);
          this.tabButtons.get(next)?.focus();
        }
      });
    }

    // Build panel contents
    this.buildPointPanel(this.tabPanels.get("point")!);
    this.buildInsertPanel(this.tabPanels.get("insert")!);
    this.buildDeletePanel(this.tabPanels.get("delete")!);

  }

  /** `persist` is false for the tab shown as the dialog opens: opening is not an edit, so it saves no draft. */
  private switchTab(kind: TabKind, persist = true): void {
    this.activeTab = kind;
    for (const [k, panel] of this.tabPanels) {
      if (k === kind) panel.show();
      else panel.hide();
    }
    for (const [k, btn] of this.tabButtons) {
      const active = k === kind;
      btn.setAttribute("aria-selected", active ? "true" : "false");
      btn.setAttribute("tabindex", active ? "0" : "-1");
      if (active) {
        btn.addClass("molbio-sdm-tab-btn--active");
      } else {
        btn.removeClass("molbio-sdm-tab-btn--active");
      }
    }
    // Clear previous results when switching tabs
    this.clearResult();
    // Persist the new tab so a future restore lands the user back on
    // the mutation mode they were exploring.
    if (persist) this.scheduleDraftSave();
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Panel builders
  // ──────────────────────────────────────────────────────────────────────────

  private buildPointPanel(panel: HTMLElement): void {
    const seqLen = this.plasmid.sequence?.length ?? 1;
    const cdsFeatures = this.plasmid.features
      .map((feature, index) => ({ feature, index }))
      .filter(({ feature }) => feature.type.toUpperCase() === "CDS" && feature.strand !== 0);
    // A pending codon change keeps its form on screen after the last CDS has left the note, so it can be cleared.
    const hasCodonForm = cdsFeatures.length > 0 || !!this.codonChange;
    if (!hasCodonForm && this.pointModeNow() === "codon") this.pointMode = "base";

    panel.createEl("p", {
      cls: "molbio-sdm-panel-desc",
      text: "Replace a single base in the template sequence, or change a codon or amino acid inside a CDS. Primers center on the mutation with ~15 bp matched arms on each side. The target mutagenic Tm is 78 °C or more; a result below it is flagged.",
    });
    // The two forms are exclusive: only the open one reaches the designer, so a leftover value in the other
    // can never override it.
    const modeBar = hasCodonForm
      ? panel.createDiv({ cls: "molbio-sdm-point-modes molbio-modal-segmented", attr: { role: "group", "aria-label": "Point mutation type" } })
      : null;
    const baseForm = panel.createDiv({ cls: "molbio-sdm-subpanel" });
    const codonForm = hasCodonForm ? panel.createDiv({ cls: "molbio-sdm-subpanel" }) : null;
    const windowEl = panel.createDiv({ cls: "molbio-sdm-window", attr: { role: "group", "aria-label": "Sequence around the change" } });
    const say = liveLines(panel);

    const refreshWindow = (): void => {
      const position = this.pointPosition;
      if (hasCodonForm && this.pointModeNow() === "codon") {
        const feature = this.plasmid.features[this.cdsFeatureIndex];
        windowEl.empty();
        say("");
        if (!feature) return;
        try {
          const readCodon = readCdsCodons(this.plasmid, feature);
          const { position: start } = readCodon(this.codonResidue);
          const oldBases = basesAt(this.plasmid, start, start + 2);
          let plan: CdsMutationPlan | undefined;
          if (this.codonChange) {
            try { plan = planCdsMutation(this.plasmid, feature, this.codonResidue, this.codonChange); }
            catch { /* Keep the reference preview while the change is incomplete. */ }
          }
          const newBases = plan?.productSequence.slice(start - 1, start + 2);
          paintWindow(windowEl, this.plasmid, start, start + 2, newBases ? `${oldBases}→${newBases}` : oldBases,
            proteinWindow(readCodon, feature, this.codonResidue, plan?.newCodon));
        } catch { /* No preview for a CDS or residue the planner cannot read. */ }
        return;
      }
      if (!Number.isInteger(position) || position < 1 || position > seqLen) {
        windowEl.empty();
        say("", `Position must be a whole number from 1 to ${seqLen.toLocaleString()}.`);
        return;
      }
      const here = basesAt(this.plasmid, position, position);
      const changed = this.pointNewBase && this.pointNewBase !== here ? this.pointNewBase : "";
      paintWindow(windowEl, this.plasmid, position, position, changed ? `${here}→${changed}` : here, proteinNear(this.plasmid, position, changed));
      say("", this.pointNewBase && !changed ? `The new base ${this.pointNewBase} is the same as the base at position ${position}.` : "");
    };

    // ── Base substitution ──────────────────────────────────────────────────
    const posRow = baseForm.createDiv({ cls: "molbio-sdm-row" });
    posRow.createEl("label", { cls: "molbio-sdm-label", text: "Position", attr: { for: "molbio-sdm-point-position" } });
    const posInput = posRow.createEl("input", {
      cls: "molbio-sdm-input-sm",
      attr: { id: "molbio-sdm-point-position", type: "number", min: "1", max: String(seqLen), step: "1", "aria-label": "Point mutation position" },
    });
    posInput.value = String(this.pointPosition);
    // Say what is there now, so the new base is chosen knowingly.
    const currentBase = posRow.createSpan({ cls: "molbio-sdm-current-base" });
    const showCurrentBase = (): void => {
      const base = this.plasmid.sequence?.[this.pointPosition - 1]?.toUpperCase();
      currentBase.textContent = base ? `Current base: ${base}` : "";
    };
    showCurrentBase();
    posInput.addEventListener("input", () => {
      this.pointPosition = Number(posInput.value);
      showCurrentBase();
      refreshWindow();
      this.scheduleDraftSave();
    });

    const baseRow = baseForm.createDiv({ cls: "molbio-sdm-row" });
    baseRow.createEl("label", { cls: "molbio-sdm-label", text: "New base", attr: { for: "molbio-sdm-point-base" } });
    const baseSelect = baseRow.createEl("select", {
      cls: "molbio-sdm-select",
      attr: { id: "molbio-sdm-point-base", "aria-label": "New base" },
    });
    baseSelect.createEl("option", { text: "Choose", value: "" });
    for (const b of ["A", "C", "G", "T"] as const) {
      baseSelect.createEl("option", { text: b, value: b });
    }
    baseSelect.value = this.pointNewBase;
    baseSelect.addEventListener("change", () => {
      this.pointNewBase = baseSelect.value as "A" | "C" | "G" | "T" | "";
      refreshWindow();
      this.scheduleDraftSave();
    });

    // ── Codon or amino acid in a CDS ───────────────────────────────────────
    let syncCodonPosition = (): boolean => false;
    if (codonForm) {
      const cdsRow = codonForm.createDiv({ cls: "molbio-sdm-row" });
      cdsRow.createEl("label", { cls: "molbio-sdm-label", text: "CDS feature", attr: { for: "molbio-sdm-cds" } });
      const cdsSelect = cdsRow.createEl("select", { cls: "molbio-sdm-select", attr: { id: "molbio-sdm-cds" } });
      cdsSelect.createEl("option", { value: "-1", text: "Choose a CDS" });
      for (const { feature, index } of cdsFeatures) cdsSelect.createEl("option", { value: String(index), text: feature.name });
      cdsSelect.value = String(this.cdsFeatureIndex);
      cdsSelect.addEventListener("change", () => {
        this.cdsFeatureIndex = Number(cdsSelect.value);
        this.cdsAtChoice = null;
        // Clear only once the position now names this CDS's residue: a residue that does not fit leaves the
        // previous coordinate, and a base compared against that would be cleared for the wrong position.
        if (syncCodonPosition()) clearBaseEqualToCurrent();
        this.scheduleDraftSave();
      });
      const residueRow = codonForm.createDiv({ cls: "molbio-sdm-row" });
      residueRow.createEl("label", { cls: "molbio-sdm-label", text: "Residue", attr: { for: "molbio-sdm-residue" } });
      const residueInput = residueRow.createEl("input", { cls: "molbio-sdm-input-sm", attr: { id: "molbio-sdm-residue", "aria-label": "Residue", type: "number", min: "1", step: "1" } });
      residueInput.value = String(this.codonResidue);
      residueInput.addEventListener("input", () => {
        this.codonResidue = Number(residueInput.value);
        // A named change such as K12R follows the residue, so the two can never name different codons.
        const named = /^([A-Z*])\d+([A-Z*])$/.exec(this.codonChange);
        if (named && Number.isSafeInteger(this.codonResidue) && this.codonResidue >= 1) {
          this.codonChange = `${named[1]}${this.codonResidue}${named[2]}`;
          changeInput.value = this.codonChange;
        }
        syncCodonPosition();
        this.scheduleDraftSave();
      });
      /** True when the position now names the residue's codon; false when it was left as it was. */
      syncCodonPosition = (): boolean => {
        const feature = this.plasmid.features[this.cdsFeatureIndex];
        if (!feature || !Number.isSafeInteger(this.codonResidue)) {
          refreshWindow();
          return false;
        }
        try {
          this.pointPosition = cdsResiduePosition(feature, this.codonResidue);
          posInput.value = String(this.pointPosition);
          showCurrentBase();
          refreshWindow();
          return true;
        } catch {
          refreshWindow();
          return false;
        }
      };
      // Only choosing another CDS clears the New base (never a rebuild of the form after a note edit, never
      // typing a residue): a New base equal to the base now at this position would be refused on Design, so
      // the form asks for one. A different base the person chose is left as it is.
      const clearBaseEqualToCurrent = (): void => {
        const baseHere = this.plasmid.sequence?.[this.pointPosition - 1]?.toUpperCase();
        if (this.cdsFeatureIndex >= 0 && baseHere && baseHere === this.pointNewBase) {
          this.pointNewBase = "";
          baseSelect.value = "";
          refreshWindow();
        }
      };
      const changeRow = codonForm.createDiv({ cls: "molbio-sdm-row" });
      changeRow.createEl("label", { cls: "molbio-sdm-label", text: "Codon or amino acid change", attr: { for: "molbio-sdm-codon-change" } });
      const changeInput = changeRow.createEl("input", { cls: "molbio-sdm-input-sm", attr: { id: "molbio-sdm-codon-change", type: "text", placeholder: "K12R or AGA" } });
      changeInput.value = this.codonChange;
      changeInput.addEventListener("input", () => {
        this.codonChange = changeInput.value.trim().toUpperCase();
        const namedResidue = this.codonChange.match(/^[A-Z*](\d+)[A-Z*]$/)?.[1];
        if (namedResidue) {
          this.codonResidue = Number(namedResidue);
          residueInput.value = namedResidue;
        }
        syncCodonPosition();
        this.scheduleDraftSave();
      });
      // Residue and the codon change only mean something inside a CDS, so they
      // wait, dimmed, until one is chosen. A change that is already pending
      // stays editable (and is never cleared here), so it can still be fixed.
      let wasIdle = true;
      const syncCodonFields = (): void => {
        const idle = this.cdsFeatureIndex < 0 && !this.codonChange;
        residueInput.disabled = idle;
        changeInput.disabled = idle;
        // A number that means nothing yet is not shown: the residue stays blank until a CDS is chosen.
        if (idle) residueInput.value = "";
        else if (wasIdle) residueInput.value = String(this.codonResidue);
        wasIdle = idle;
      };
      residueInput.placeholder = "e.g. 12";
      changeInput.addEventListener("change", syncCodonFields);
      cdsSelect.addEventListener("change", syncCodonFields);
      syncCodonFields();
    }

    // ── Form switch ────────────────────────────────────────────────────────
    const forms: [PointMode, string, HTMLElement | null][] = [
      ["base", "Base substitution (nt)", baseForm],
      ["codon", "Codon / amino acid (CDS)", codonForm],
    ];
    const buttons = new Map<PointMode, HTMLButtonElement>();
    const showForm = (mode: PointMode, userChose: boolean): void => {
      this.pointMode = mode;
      for (const [kind, , form] of forms) {
        if (form) form.hidden = kind !== mode;
        buttons.get(kind)?.setAttribute("aria-pressed", String(kind === mode));
        buttons.get(kind)?.classList.toggle("is-active", kind === mode);
      }
      // The codon form's position is the chosen residue's codon, whichever form was open before.
      if (mode === "codon") syncCodonPosition();
      refreshWindow();
      if (userChose) this.scheduleDraftSave();
    };
    if (modeBar) {
      for (const [kind, label] of forms) {
        const btn = modeBar.createEl("button", { cls: "molbio-modal-segmented-btn", text: label, attr: { type: "button", "aria-pressed": "false" } });
        btn.addEventListener("click", () => showForm(kind, true));
        buttons.set(kind, btn);
      }
    }
    showForm(hasCodonForm ? this.pointModeNow() : "base", false);
  }

  private buildInsertPanel(panel: HTMLElement): void {
    panel.createEl("p", {
      cls: "molbio-sdm-panel-desc",
      text: "Insert a sequence after the given position. Primers center on the mutation with ~15 bp matched arms on each side. The target mutagenic Tm is 78 °C or more; a result below it is flagged.",
    });

    const seqLen = this.plasmid.sequence?.length ?? 1;

    // Position
    const posRow = panel.createDiv({ cls: "molbio-sdm-row" });
    posRow.createEl("label", { cls: "molbio-sdm-label", text: "Insert after position", attr: { for: "molbio-sdm-insert-position" } });
    const posInput = posRow.createEl("input", {
      cls: "molbio-sdm-input-sm",
      attr: { id: "molbio-sdm-insert-position", type: "number", min: "1", max: String(seqLen), step: "1", "aria-label": "Insertion position" },
    });
    posInput.value = String(this.insertPosition);

    // Insertion sequence
    const seqRow = panel.createDiv({ cls: "molbio-sdm-row" });
    seqRow.createEl("label", { cls: "molbio-sdm-label", text: "Insertion (ACGT)", attr: { for: "molbio-sdm-insert-sequence" } });
    const seqInput = seqRow.createEl("textarea", {
      cls: "molbio-sdm-textarea",
      attr: {
        id: "molbio-sdm-insert-sequence",
        rows: "2",
        placeholder: "e.g. GCTATC",
        spellcheck: "false",
        autocorrect: "off",
        autocapitalize: "off",
      },
    });
    seqInput.value = this.insertSequence;

    const windowEl = panel.createDiv({ cls: "molbio-sdm-window", attr: { role: "group", "aria-label": "Sequence around the insertion" } });
    const say = liveLines(panel);
    const refresh = (): void => {
      const position = this.insertPosition;
      const insertion = this.insertSequence ?? "";
      const placed = Number.isInteger(position) && position >= 1 && position <= seqLen;
      const problems = [
        placed ? "" : `Position must be a whole number from 1 to ${seqLen.toLocaleString()}.`,
        /[^ACGT]/.test(insertion) ? "Use only A, C, G, and T." : "",
        insertion.length > MAX_EDIT_BP ? `Insertions are limited to ${MAX_EDIT_BP} bp (this one is ${insertion.length}).` : "",
        placed ? frameshiftNote(this.plasmid, position, insertion.length) : "",
      ].filter(Boolean);
      if (placed) paintWindow(windowEl, this.plasmid, position + 1, position, `+${insertion}`, proteinNear(this.plasmid, position));
      else windowEl.empty();
      say(insertion ? `Inserting ${insertion.length} bp` : "", problems.join(" "));
    };
    posInput.addEventListener("input", () => {
      this.insertPosition = Number(posInput.value);
      refresh();
      this.scheduleDraftSave();
    });
    seqInput.addEventListener("input", () => {
      this.insertSequence = seqInput.value.replace(/\s+/g, "").toUpperCase();
      refresh();
      this.scheduleDraftSave();
    });
    refresh();
  }

  private buildDeletePanel(panel: HTMLElement): void {
    panel.createEl("p", {
      cls: "molbio-sdm-panel-desc",
      text: `Delete a range of bases (1-based, inclusive, max ${MAX_EDIT_BP} bp). Primers center on the mutation with ~15 bp matched arms on each side. The target mutagenic Tm is 78 °C or more; a result below it is flagged.`,
    });

    const seqLen = this.plasmid.sequence?.length ?? 1;
    const rangeInput = (label: string, id: string, aria: string, value: number): HTMLInputElement => {
      const row = panel.createDiv({ cls: "molbio-sdm-row" });
      row.createEl("label", { cls: "molbio-sdm-label", text: label, attr: { for: id } });
      const input = row.createEl("input", {
        cls: "molbio-sdm-input-sm",
        attr: { id, type: "number", min: "1", max: String(seqLen), step: "1", "aria-label": aria },
      });
      input.value = String(value);
      return input;
    };
    const startInput = rangeInput("Start", "molbio-sdm-delete-start", "Deletion start position", this.deleteStart);
    const endInput = rangeInput("End", "molbio-sdm-delete-end", "Deletion end position", this.deleteEnd);

    const windowEl = panel.createDiv({ cls: "molbio-sdm-window", attr: { role: "group", "aria-label": "Sequence around the deletion" } });
    const say = liveLines(panel);
    const refresh = (): void => {
      const { deleteStart: start, deleteEnd: end } = this;
      windowEl.empty();
      if (![start, end].every((value) => Number.isInteger(value) && value >= 1 && value <= seqLen)) {
        say("", `Start and end must be whole numbers from 1 to ${seqLen.toLocaleString()}.`);
        return;
      }
      const wraps = end < start;
      if (wraps && this.plasmid.topology !== "circular") {
        say("", "A linear plasmid cannot delete across its end: choose an end at or after the start.");
        return;
      }
      const length = wraps ? seqLen - start + 1 + end : end - start + 1;
      if (length > MAX_EDIT_BP) {
        say(`Deleting ${length} bp`, `Deletions are limited to ${MAX_EDIT_BP} bp.`);
        return;
      }
      const to = wraps ? end + seqLen : end;
      paintWindow(windowEl, this.plasmid, start, to, basesAt(this.plasmid, start, to), proteinNear(this.plasmid, start), true);
      say(`Deleting ${length} bp`, frameshiftNote(this.plasmid, start, length));
    };
    startInput.addEventListener("input", () => {
      this.deleteStart = Number(startInput.value);
      refresh();
      this.scheduleDraftSave();
    });
    endInput.addEventListener("input", () => {
      this.deleteEnd = Number(endInput.value);
      refresh();
      this.scheduleDraftSave();
    });
    refresh();
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Design runner
  // ──────────────────────────────────────────────────────────────────────────

  private async runDesign(): Promise<void> {
    const generation = ++this.designGeneration;
    this.clearResult();

    try {
      const source = await captureVaultPlasmidSource(this.app, this.sourceFile.path);
      if (generation !== this.designGeneration) return;
      const revision = computeTemplateBasesRevision(source.plasmid);
      const selectedCds = this.plasmid.features[this.cdsFeatureIndex];
      if (selectedCds && !this.cdsAtChoice) this.cdsAtChoice = { start: selectedCds.start, end: selectedCds.end, strand: selectedCds.strand };
      const changed = revision !== this.templateRevision;
      const annotations = (plasmid: Plasmid): string => JSON.stringify(plasmid.features.map(({ id: _id, ...feature }) => feature));
      const annotationsChanged = annotations(this.plasmid) !== annotations(source.plasmid);
      if (changed) {
        const before = this.plasmid.sequence ?? "";
        const after = source.plasmid.sequence ?? "";
        let first = 0;
        while (first < Math.min(before.length, after.length) && before[first] === after[first]) first++;
        const detail = before !== after
          ? ` First changed base: ${first + 1} (${before[first] ?? "end"} → ${after[first] ?? "end"})${before.length === after.length ? "" : `; length ${before.length.toLocaleString()} → ${after.length.toLocaleString()} bp`}.`
          : " Topology or joined annotations changed.";
        this.templateNotice = `Using the current template.${detail} Review the new primers.`;
      }
      this.previewSource = source;
      this.plasmid = source.plasmid;
      this.templateRevision = revision;
      if (selectedCds) {
        const byId = selectedCds.id ? this.plasmid.features.findIndex((feature) => feature.id === selectedCds.id) : -1;
        // Source snapshots assign temporary ids to legacy annotations. Their
        // unchanged scientific fields still identify the selected CDS.
        this.cdsFeatureIndex = byId >= 0 ? byId : this.plasmid.features.findIndex((feature) => feature.name === selectedCds.name
          && feature.start === selectedCds.start && feature.end === selectedCds.end && feature.strand === selectedCds.strand
          && feature.type === selectedCds.type && feature.notes === selectedCds.notes);
      }
      if (changed || annotationsChanged) {
        for (const [kind, panel] of this.tabPanels) {
          panel.empty();
          if (kind === "point") this.buildPointPanel(panel);
          else if (kind === "insert") this.buildInsertPanel(panel);
          else this.buildDeletePanel(panel);
        }
      }
      // The note may have moved or reversed the CDS the codon change was written for: say so, never design it on new coordinates.
      const now = this.plasmid.features[this.cdsFeatureIndex];
      const was = this.cdsAtChoice;
      const readsCodonChange = this.activeTab === "point" && this.pointModeNow() === "codon";
      if (readsCodonChange && this.codonChange && now && was && (now.start !== was.start || now.end !== was.end || now.strand !== was.strand)) {
        this.showError(`The CDS ${now.name} was changed in the note (its position or strand) after you chose it. Choose it again, then press Design primers.`);
        return;
      }
    } catch (err) {
      if (generation === this.designGeneration) this.showError(err instanceof Error ? err.message : String(err));
      return;
    }

    if (this.templateNotice) this.resultEl.createEl("p", {
      cls: "molbio-sdm-hint", text: this.templateNotice, attr: { role: "status" },
    });

    let mutation: SdmMode;
    try {
      mutation = this.buildMutation();
    } catch (err) {
      this.showError(sdmErrorWords(err instanceof Error ? err.message : String(err)));
      return;
    }

    let result: SdmPrimerResult;
    try {
      result = designSdmPrimers(this.plasmid, mutation);
    } catch (err) {
      this.showError(sdmErrorWords(err instanceof Error ? err.message : String(err)));
      return;
    }

    this.lastResult = result;
    this.renderResult(result);
  }

  private buildMutation(): SdmMode {
    const position = (value: number): number => {
      if (!Number.isSafeInteger(value) || value < 1 || value > (this.plasmid.sequence?.length ?? 0)) {
        throw new Error("Mutation position is out of range; enter a whole number within the template.");
      }
      return value;
    };
    switch (this.activeTab) {
      case "point":
        this.lastCodonPlan = null;
        // Only the open form counts: a base left in the other form never overrides a codon change, or the reverse.
        if (this.pointModeNow() === "codon") {
          const feature = this.plasmid.features[this.cdsFeatureIndex];
          if (!feature) throw new Error("Choose a CDS feature.");
          if (!this.codonChange) throw new Error("Enter a codon or amino acid change, such as K12R or AGA.");
          const namedResidue = this.codonChange.match(/^[A-Z*](\d+)[A-Z*]$/)?.[1];
          const plan = planCdsMutation(this.plasmid, feature, namedResidue ? Number(namedResidue) : this.codonResidue, this.codonChange);
          this.lastCodonPlan = plan;
          this.lastCodonFeature = Object.freeze({ ...feature });
          const genomicCodon = plan.productSequence.slice(plan.position - 1, plan.position + 2);
          return { kind: "replace", position: plan.position, newCodon: genomicCodon };
        }
        if (!this.pointNewBase) throw new Error("Choose the new base.");
        return {
          kind: "point",
          position: position(this.pointPosition),
          newBase: this.pointNewBase,
        };
      case "insert":
        if (!this.insertSequence) {
          throw new Error("Insertion sequence is empty.");
        }
        return {
          kind: "insert",
          position: position(this.insertPosition),
          insertion: this.insertSequence,
        };
      case "delete":
        return {
          kind: "delete",
          start: position(this.deleteStart),
          end: position(this.deleteEnd),
        };
    }
  }

  private showError(msg: string): void {
    this.errorEl.setText(msg);
    this.errorEl.show();
  }

  private clearResult(): void {
    this.lastResult = null;
    this.lastCodonPlan = null;
    this.lastCodonFeature = null;
    this.errorEl.hide();
    this.errorEl.setText("");
    this.resultEl.empty();
    // Empty again, so drop the populated marker and its separator/spacing.
    this.resultEl.removeAttribute("data-populated");
    this.mutantName = "";
    this.designBtn?.classList.add("mod-cta");
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Result renderer
  // ──────────────────────────────────────────────────────────────────────────

  private renderResult(result: SdmPrimerResult): void {
    const container = this.resultEl;
    container.empty();
    // Results are about to have content — draw the separator/spacing now.
    container.setAttribute("data-populated", "true");

    if (this.templateNotice) container.createEl("p", {
      cls: "molbio-sdm-hint", text: this.templateNotice, attr: { role: "status" },
    });

    // Label
    container.createEl("h4", {
      cls: "molbio-sdm-result-label",
      text: result.label,
    });
    if (this.lastCodonPlan) {
      const plan = this.lastCodonPlan;
      container.createEl("p", {
        cls: "molbio-sdm-panel-desc",
        text: `Codon ${plan.oldCodon} → ${plan.newCodon} · amino acid ${plan.oldAminoAcid}${plan.residue}${plan.newAminoAcid}`,
      });
    }

    // Warnings
    if (result.warnings.length > 0) {
      const warnEl = container.createDiv({ cls: "molbio-sdm-warnings" });
      const shared = new Set(result.warnings.filter((w) => w.startsWith("Forward: ") && result.warnings.includes(w.replace(/^Forward: /, "Reverse: "))).map((w) => w.slice(9)));
      for (const w of new Set(result.warnings.map((w) => shared.has(w.replace(/^(Forward|Reverse): /, "")) ? `Both primers: ${w.replace(/^(Forward|Reverse): /, "")}` : w))) {
        warnEl.createDiv({ cls: "molbio-sdm-warning-item", text: w });
      }
    }

    // Primers table
    // Primer sequences and Tm stay on one line; the table scrolls
    // sideways inside its own wrap instead of wrapping mid-sequence.
    const tableWrap = container.createDiv({ cls: "molbio-sdm-primers-wrap" });
    const table = tableWrap.createEl("table", { cls: "molbio-sdm-primers-table" });
    const thead = table.createEl("thead");
    const hrow = thead.createEl("tr");
    for (const h of ["Primer", "Sequence", "Length", "Mutagenic Tm", "GC%"]) {
      hrow.createEl("th", { text: h });
    }

    const tbody = table.createEl("tbody");

    for (const [label, primer] of [
      ["Forward", result.forward],
      ["Reverse", result.reverse],
    ] as const) {
      const row = tbody.createEl("tr");
      row.createEl("td", { text: label });
      const seqTd = row.createEl("td");
      const code = seqTd.createEl("code", { cls: "molbio-sdm-seq" });
      const changed = result.changedPrimerRange;
      if (changed) {
        const start = label === "Forward" ? changed.start : primer.sequence.length - changed.end;
        const end = label === "Forward" ? changed.end : primer.sequence.length - changed.start;
        code.createSpan({ text: primer.sequence.slice(0, start) });
        code.createEl("mark", { cls: "molbio-sdm-mutated", text: primer.sequence.slice(start, end) });
        code.createSpan({ text: primer.sequence.slice(end) });
      } else {
        code.setText(primer.sequence);
      }
      row.createEl("td", { text: String(primer.length) });
      const tmStr = isNaN(primer.tm) ? "N/A" : `${primer.tm.toFixed(1)} \u00b0C`;
      row.createEl("td", { text: tmStr });
      row.createEl("td", { text: `${primer.gc.toFixed(0)}%` });
    }

    const method = container.createEl("details", { cls: "molbio-primer-tm-method" });
    method.createEl("summary", { text: "Tm method" });
    method.createEl("p", { text: "These estimates use an empirical mismatch-primer model: Tm = 81.5 + 0.41 × %GC − 675/N − % mismatch, where N is the annealing length." });

    const addButton = (row: HTMLElement, text: string, onClick: () => void): HTMLButtonElement => {
      const button = row.createEl("button", { cls: "molbio-sdm-action-btn", text, attr: { type: "button" } });
      button.addEventListener("click", onClick);
      return button;
    };

    // Copy buttons row
    const copyRow = container.createDiv({ cls: "molbio-sdm-copy-row" });
    addButton(copyRow, "Copy forward", () => this.copyToClipboard(result.forward.sequence, "Forward primer copied"));
    addButton(copyRow, "Copy reverse", () => this.copyToClipboard(result.reverse.sequence, "Reverse primer copied"));
    addButton(copyRow, "Copy as FASTA", () => this.copyToClipboard([
      `>SDM_fwd_${result.label}`,
      result.forward.sequence,
      `>SDM_rev_${result.label}`,
      result.reverse.sequence,
    ].join("\n"), "Primers copied as FASTA"));

    // Action buttons row
    const actionRow = container.createDiv({ cls: "molbio-sdm-action-row" });
    addButton(actionRow, "Save pair to primer library", () => this.savePairToLibrary(result));
    this.savePrimersButton = addButton(actionRow, "Save primers to map", () => void this.savePrimersToMap(result));
    this.savePrimersButton.disabled = this.savingPrimers;

    // The mutant's name sits beside its Create button: left empty it is "<plasmid> <mutation>"; a typed name names the note.
    const nameRow = container.createDiv({ cls: "molbio-sdm-row molbio-sdm-name-row" });
    nameRow.createEl("label", { cls: "molbio-sdm-label", text: "Mutant name", attr: { for: "molbio-sdm-mutant-name" } });
    const nameInput = nameRow.createEl("input", {
      cls: "molbio-sdm-name-input",
      attr: { id: "molbio-sdm-mutant-name", type: "text", placeholder: `${this.plasmid?.name ?? ""} ${this.mutantLabel(result)}`.trim() },
    });
    nameInput.value = this.mutantName ?? "";
    nameInput.addEventListener("input", () => { this.mutantName = nameInput.value; });

    // The mutagenesis product, not only its primers.
    const mutantBtn = nameRow.createEl("button", {
      cls: "mod-cta molbio-sdm-action-btn",
      text: "Create mutant plasmid",
      attr: { type: "button" },
    });
    mutantBtn.addEventListener("click", () => void this.createMutantPlasmid(result, mutantBtn));
    // With results on screen the next step is the mutant, not another design.
    this.designBtn?.classList.remove("mod-cta");
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Save to map
  // ──────────────────────────────────────────────────────────────────────────

  private async savePrimersToMap(result: SdmPrimerResult): Promise<void> {
    const templateRevision = this.templateRevision;
    const codonFeature = this.lastCodonFeature;
    const buildLine = (
      name: string,
      start: number,
      end: number,
      strand: 1 | -1,
    ): string => {
      const strandStr = strand === 1 ? '"+"' : '"-"';
      const needsQuotes =
        /[:{},[\]#&*!|>'"%@`\n]/.test(name) ||
        name !== name.trim() ||
        name.length === 0;
      const safeName = needsQuotes ? JSON.stringify(name) : name;
      return `  - { name: ${safeName}, start: ${start}, end: ${end}, strand: ${strandStr}, type: primer_bind }`;
    };

    const safeMutLabel = result.label.replace(/[^A-Za-z0-9_-]/g, "_");
    const primers = result.templateBindingSpans.flatMap(({ start, end }, index) => {
      const arm = result.templateBindingSpans.length > 1 ? `_arm${index + 1}` : "";
      return [
        { name: `SDM_fwd_${safeMutLabel}${arm}`, start, end, strand: 1 as const },
        { name: `SDM_rev_${safeMutLabel}${arm}`, start, end, strand: -1 as const },
      ];
    });

    if (this.savingPrimers) return;
    this.savingPrimers = true;
    if (this.savePrimersButton) this.savePrimersButton.disabled = true;
    let added = 0;
    try {
      await this.app.vault.process(this.sourceFile, (source) => {
        const block = extractFirstPlasmidBlock(source);
        const current = block ? parsePlasmidBlock(block) : null;
        if (!current?.ok || computeTemplateBasesRevision(current.plasmid) !== templateRevision) {
          throw new Error("The template changed; click Design primers to use the current sequence before saving.");
        }
        this.assertCodonFeatureCurrent(current.plasmid, codonFeature);
        const missing = primers.filter(primer => !current.plasmid.features.some(feature =>
          feature.type.toLowerCase() === "primer_bind" && feature.name === primer.name
          && feature.start === primer.start && feature.end === primer.end && feature.strand === primer.strand));
        added = missing.length;
        return missing.reduce((body, primer) => insertFeatureLine(body,
          buildLine(primer.name, primer.start, primer.end, primer.strand)), source);
      });
      notify.ok(added ? `Added ${added} SDM primer_bind features.` : "These primers are already on the map.");
      // Successful save — the user committed the primer design to the
      // map, so the recovery draft is no longer worth keeping.
      this.clearDraftState();
      this.dismissRestoreBanner();
    } catch (err) {
      notify.error("Save", err);
    } finally {
      this.savingPrimers = false;
      if (this.savePrimersButton) this.savePrimersButton.disabled = false;
    }
  }

  /** Offer the primer pair to the primer library, each primer with the template span it binds. */
  private savePairToLibrary(result: SdmPrimerResult): void {
    const spans = result.templateBindingSpans;
    const label = result.label.replace(/[^A-Za-z0-9_-]/g, "_");
    const primer = (direction: "forward" | "reverse") => {
      const sequence = result[direction].sequence;
      return {
        sequence,
        tm: parseFloat(tmNearestNeighbor(sequence).toFixed(1)),
        gc: parseFloat(gcContent(sequence).toFixed(1)),
        suggestedName: `SDM_${direction === "forward" ? "fwd" : "rev"}_${label}`,
        source: {
          templateName: this.plasmid.name,
          templatePath: this.sourceFile.path,
          bindingStart: spans[0].start,
          bindingEnd: spans[spans.length - 1].end,
          strand: direction === "forward" ? 1 : -1,
        } satisfies PrimerSaveSource,
      };
    };
    const forward = primer("forward");
    const session = this.captureModalSession();
    new SaveToLibraryDialog(this.app, forward.sequence, forward.tm, forward.gc, "forward", () => {
      this.clearDraftState();
      this.dismissRestoreBanner();
    }, {
      suggestedName: forward.suggestedName,
      source: forward.source,
      templatePath: this.sourceFile.path,
      templateRevision: this.templateRevision,
      receiptHost: () => this.isModalSessionCurrent(session) ? this.contentEl : null,
      onOpenLibrary: () => { if (this.isModalSessionCurrent(session)) this.closeNow(); },
      companion: primer("reverse"),
    }).open();
  }

  /** Short mutation name for the product: "K12R" for a protein change, else the primer label. */
  private mutantLabel(result: SdmPrimerResult): string {
    const plan = this.lastCodonPlan;
    return plan ? `${plan.oldAminoAcid}${plan.residue}${plan.newAminoAcid}` : result.label;
  }

  /** Only the selected CDS's coding inputs belong to a codon design. Other
   * annotations, ordering and prose may change without invalidating it. */
  private assertCodonFeatureCurrent(plasmid: Plasmid, reviewed: Readonly<Feature> | null): void {
    if (!reviewed) return;
    const codingInput = (feature: Readonly<Feature>): string => JSON.stringify([
      feature.start, feature.end, feature.strand, feature.type.toUpperCase(),
      (feature.notes ?? "").split(/\r?\n/).filter((line) => {
        const qualifier = line.match(/^\[GenBank qualifier: (.+)\]$/);
        if (!qualifier) return /^\[GenBank (?:multipart )?location:/.test(line);
        try {
          const pair: unknown = JSON.parse(qualifier[1]);
          return Array.isArray(pair) && ["codon_start", "transl_table", "transl_except", "exception",
            "ribosomal_slippage", "codon", "pseudo", "pseudogene"].includes(String(pair[0]).trim().toLowerCase());
        } catch {
          return /codon_start|transl_table|transl_except|exception|ribosomal_slippage|codon|pseudo|pseudogene/i.test(qualifier[1]);
        }
      }).sort(),
      unsupportedGenBankCdsQualifier(feature.notes),
      genBankPartialEnds(plasmid, feature),
    ]);
    const expected = codingInput(reviewed);
    // Legacy notes get fresh temporary IDs on parse. Prefer a retained ID,
    // then match the exact coding inputs rather than the feature-array index.
    const byId = reviewed.id ? plasmid.features.find((feature) => feature.id === reviewed.id) : undefined;
    if (byId ? codingInput(byId) !== expected : !plasmid.features.some((feature) => codingInput(feature) === expected)) {
      throw new Error("The selected CDS changed; design primers again before saving.");
    }
  }

  /**
   * Write the plasmid the primers produce as a new note beside the template
   * and open it in the workbench. Uses the shared cloning product helpers
   * (native-cloning-save.ts) so the note matches other cloning outputs.
   */
  private async createMutantPlasmid(result: SdmPrimerResult, button: HTMLButtonElement): Promise<void> {
    const generation = this.designGeneration;
    const templateRevision = this.templateRevision;
    const codonFeature = this.lastCodonFeature;
    const label = this.mutantLabel(result);
    if (button.disabled || result !== this.lastResult) return;
    button.disabled = true;
    button.setAttribute("aria-busy", "true");
    const previousText = button.textContent;
    button.textContent = "Creating plasmid…";
    try {
      await afterFirstPaint();
      const source = this.previewSource
        ? await assertVaultPlasmidSourceCurrent(this.app, this.previewSource, false, computeTemplateBasesRevision)
        : await captureVaultPlasmidSource(this.app, this.sourceFile.path);
      if (generation !== this.designGeneration) return;
      if (computeTemplateBasesRevision(source.plasmid) !== templateRevision) {
        throw new VaultPlasmidSourceChangedError(source.path, templateRevision, source.revision);
      }
      this.assertCodonFeatureCurrent(source.plasmid, codonFeature);
      const mutant: Plasmid = applySdmMutation(source.plasmid, result.mutation, `${this.plasmid.name} ${label}`);
      const timestamp = localDate();
      const { file, naming } = await createGeneratedOutputFile(
        this.app,
        this.mutantName?.trim() || mutant.name,
        cloningProductNamingOptions(this.sourceFile.path, {
          fallback: "sdm-mutant",
          displayMax: 48,
        }, this.app),
        (naming) => buildCloningProductNote({ ...mutant, name: outputIdentityName(naming) }, {
          mode: "created",
          source: `site-directed mutagenesis (${this.plasmid.name} ${label})`,
          timestamp,
          sourceNoteName: this.sourceFile.path,
          parentNoteNames: [this.sourceFile.path],
          sourcePrivate: source.isPrivate,
          extraFrontmatter: { "molbio-mutation": label },
        }),
        { sourceSnapshots: [source], sourcePrivate: () => source.isPrivate, validateBeforeAttempt: async () => {
          await assertVaultPlasmidSourceCurrent(this.app, source);
          if (generation !== this.designGeneration) throw new Error("Mutation changed. Design primers again before creating the plasmid.");
        } },
      );
      notify.ok(`Created "${naming.displayName}" (${mutant.length.toLocaleString()} bp) → ${naming.filePath}`);
      this.clearDraftState();
      this.close();
      if (file instanceof TFile) {
        // The operation id marks this entry as the product's own save, so the
        // provenance views do not add a second creation event for the note.
        await logActivity(this.app, file, "create-plasmid", `SDM ${label} of ${this.plasmid.name} → ${naming.displayName}`,
          "user", { operationId: "sdm", outputNotePath: file.path });
        await openCloningProduct(this.app, file);
        const mutationPosition = result.mutation.kind === "delete" ? result.mutation.start
          : result.mutation.kind === "insert" ? result.mutation.position + 1
            : this.getMutationCenter(result.mutation);
        const position = Math.min(mutant.length, Math.max(1, mutationPosition));
        dispatchSelectionHandoff({
          kind: "range", source: "jump", filePath: file.path,
          range: { start: position, end: position, label: `Mutation at ${position}` },
        });
      }
    } catch (err) {
      button.disabled = false;
      button.removeAttribute("aria-busy");
      button.textContent = previousText;
      notify.error("Create mutant plasmid", err);
    }
  }

  private getMutationCenter(mutation: SdmMode): number {
    if (mutation.kind === "point") return mutation.position;
    if (mutation.kind === "replace") return mutation.position + 1;
    if (mutation.kind === "insert") return mutation.position;
    return Math.round((mutation.start + mutation.end) / 2);
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Clipboard
  // ──────────────────────────────────────────────────────────────────────────

  private copyToClipboard(text: string, successMsg: string): void {
    if (!navigator.clipboard?.writeText) {
      notify.copyFailed("no-api");
      return;
    }
    void copyStandaloneExport(this.app, text, [this.sourceFile.path])
      .then(() => notify.ok(successMsg))
      .catch(error => notify.error("Copy", error));
  }
}
