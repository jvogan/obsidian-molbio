/**
 * find-replace-modal.ts — IUPAC-aware find-and-replace modal for plasmid sequences.
 *
 * Allows the user to search a plasmid sequence using IUPAC ambiguity codes and
 * replace matches with a literal ACGTN string. Integrates with the undo stack
 * so the operation can be undone via the standard Cmd+Z command.
 *
 * Usage:
 *   new FindReplaceModal({ app, plasmid, file, undoStack }).open();
 */

import { App, Setting, TFile, type ButtonComponent } from "obsidian";
import { notify } from "../util/notify";
import { isMacOS } from "../util/platform";
import { focusedView } from "../util/focused-view";
import { reverseComplement } from "../plasmid/bio";
import type { Plasmid } from "../plasmid/types";
import type { FeatureUndoStack } from "../undo-stack";
import {
  buildIupacReplacementPlan,
  findIupacMatches,
  type IupacMatch,
} from "../plasmid/iupac-match";
import {
  extractPlasmidBlockBody,
} from "../plasmid/feature-yaml";
import {
  applySequenceEditToSource,
  applySequenceEditPreviewsToSource,
  sequenceEditAnchorsFingerprint,
} from "../plasmid/sequence-edit-source";
import { previewSequenceEdit, type SequenceEditPreview } from "../plasmid/sequence-edit";
import { followPinsThroughEdits } from "./translation-pin-sync";
import { parsePlasmidBlock } from "../plasmid/parse";
import type { Feature } from "../plasmid/types";
import { MolBioModal } from "./molbio-modal";
import { processNoteTextWithActivity } from "./activity-log";

// ────────────────────────────────────────────────────────────────────────────
// Conflict sentinels
// ────────────────────────────────────────────────────────────────────────────

/**
 * Thrown from inside handleReplaceAll's `vault.process`
 * callback when the file no longer contains a parseable plasmid block (e.g.
 * the user just opened the file in a text editor and removed the fences
 * between modal-open and Replace click). Aborts the write instead of
 * committing a malformed body derived from the stale snapshot.
 */
export class FindReplaceSourceDriftError extends Error {
  readonly path: string;
  readonly detail: string;
  constructor(path: string, detail: string) {
    super(
      `Sequence changed externally at "${path}": ${detail}. Close and reopen Find and Replace.`,
    );
    this.name = "FindReplaceSourceDriftError";
    this.path = path;
    this.detail = detail;
  }
}

function extractFirstPlasmidBlock(markdown: string): string | null {
  try {
    return extractPlasmidBlockBody(markdown);
  } catch {
    return null;
  }
}

// Bind joined-record disclosure to the DNA, topology and annotations reviewed
// in the confirmation, while allowing unrelated note prose to change.
function multipartReviewFingerprint(plasmid: Plasmid): string | null {
  return plasmid.multipart ? JSON.stringify([plasmid.length, plasmid.sequence, plasmid.topology, plasmid.multipart]) : null;
}

// ────────────────────────────────────────────────────────────────────────────
// Public interface
// ────────────────────────────────────────────────────────────────────────────

export interface FindReplaceModalOptions {
  app: App;
  plasmid: Plasmid;
  file: TFile;
  undoStack?: FeatureUndoStack;
  onRevealMatch?: (startBp: number, endBp: number, avoidRect?: DOMRect) => void | Promise<void>;
  onReplaced?: () => void | Promise<void>;
}

// ────────────────────────────────────────────────────────────────────────────
// Stable ids
// ────────────────────────────────────────────────────────────────────────────

// aria-describedby targets need stable ids
// that survive each modal-open lifecycle. The counter is module-scoped so
// concurrent open()s (vanishingly rare for this modal but cheap to defend
// against) still get unique ids.
let findReplaceControlId = 0;

function nextFindReplaceControlId(prefix: string): string {
  findReplaceControlId += 1;
  return `molbio-find-replace-${prefix}-${findReplaceControlId}`;
}

// ────────────────────────────────────────────────────────────────────────────
// Validation helpers
// ────────────────────────────────────────────────────────────────────────────

/** Return true if every character in s is a valid IUPAC nucleotide code. */
function isValidIupac(s: string): boolean {
  return /^[ACGTNRYWSKMBDHVacgtnrywskmdbhv]+$/.test(s);
}

/** Return true if every character in s is a valid replacement base (ACGTN only). */
function isValidReplacement(s: string): boolean {
  return s.length === 0 || /^[ACGTNacgtn]+$/.test(s);
}

// ────────────────────────────────────────────────────────────────────────────
// FindReplaceModal
// ────────────────────────────────────────────────────────────────────────────

export class FindReplaceModal extends MolBioModal {
  private plasmid: Plasmid;
  private readonly file: TFile;
  private readonly undoStack?: FeatureUndoStack;
  private readonly onRevealMatch?: FindReplaceModalOptions["onRevealMatch"];
  private readonly onReplaced?: () => void | Promise<void>;

  // Form state
  private findText = "";
  private replaceText = "";
  private bothStrands = false;

  // UI elements updated dynamically
  private matchListEl!: HTMLElement;
  private matchCountEl!: HTMLElement;
  private findErrorEl!: HTMLElement;
  private replaceErrorEl!: HTMLElement;
  private replaceAllBtn!: ButtonComponent;
  /** Find button — held so we can disable it during in-flight scans. */
  private findBtn!: HTMLButtonElement;
  /** sr-only live region — announces match count + replace summary to SRs. */
  private srAnnounceEl!: HTMLElement;
  /** Refs to the find / replace inputs so
   *  we can set aria-invalid + aria-describedby on the offending field at
   *  validation time. The Setting API hides the inputs in a callback so we
   *  capture them at construction. */
  private findInputEl!: HTMLInputElement;
  private replaceInputEl!: HTMLInputElement;

  // Last computed matches (updated after Find is clicked)
  private lastMatches: IupacMatch[] = [];

  constructor(opts: FindReplaceModalOptions) {
    // Sentence-case action + em-dash plasmid context, mirroring
    // "Design primers — pUC19" / "Restriction digest — pUC19". The (IUPAC)
    // parenthetical signals the search semantics so the user knows ambiguity
    // codes are honored. The visual de-emphasis (muted color / regular weight
    // for "(IUPAC)") is applied via DOM patching in onOpen() — see below.
    super(opts.app, { title: `Find and replace (IUPAC) — ${opts.plasmid.name}` });
    this.plasmid = opts.plasmid;
    this.file = opts.file;
    this.undoStack = opts.undoStack;
    this.onRevealMatch = opts.onRevealMatch;
    this.onReplaced = opts.onReplaced;
  }

  onOpen(): void {
    super.onOpen();
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("molbio-find-replace-modal");

    // Rebuild the title so "(IUPAC)" reads as a muted
    // format-hint aside rather than competing with the action verb. Base
    // class already set the plain-text title for SR (aria-labelledby points
    // at titleEl). We replace the textContent with structured spans so the
    // muted treatment is purely visual — the accessible name still reads
    // "Find and replace (IUPAC) — pUC19" because `textContent` of the
    // combined spans matches exactly.
    if (this.titleEl) {
      this.titleEl.empty();
      this.titleEl.createSpan({ text: "Find and replace " });
      this.titleEl.createSpan({
        cls: "molbio-find-replace-title-hint",
        text: "(IUPAC)",
        attr: {
          style: "font-weight: 400; font-style: italic; color: var(--text-muted);",
        },
      });
      this.titleEl.appendText(` — ${this.plasmid.name}`);
    }

    // ── Plasmid info ──────────────────────────────────────────────────────
    if (this.plasmid.sequence) {
      contentEl.createEl("p", {
        cls: "molbio-find-replace-info",
        text: `${this.plasmid.length.toLocaleString()} bp \u00b7 ${this.plasmid.topology}`,
      });
    } else {
      // Actionable empty state. Instead of just
      // telling the user "no sequence attached", offer two concrete
      // next steps: open the plasmid view (where they can paste a
      // sequence into the body) or import one from GenBank.
      const warn = contentEl.createDiv({
        cls: "molbio-find-replace-info molbio-find-replace-warn molbio-find-replace-empty",
      });
      warn.createEl("p", {
        text: "This plasmid has no sequence field. Add a sequence to use Find and replace.",
      });
      const actions = warn.createDiv({
        cls: "molbio-find-replace-empty-actions",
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
        // Try the plugin-prefixed id first, then the bare id (Obsidian
        // normalises both — see connections-center-modal.ts).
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
    }

    // ── Find input ────────────────────────────────────────────────────────
    // The IUPAC ambiguity legend lives in a styled `.molbio-modal-hint-mono`
    // block with a faint background rather than in `.setDesc()`, so it parses
    // as a code-style aside instead of a paragraph that breaks awkwardly
    // across two lines.
    //
    // Assign stable ids to the input + the
    // error span and wire aria-describedby so screen-reader users hear the error in
    // context with the field. The Obsidian Setting's `setName` div is not a
    // real <label>, so we also link to it via aria-labelledby so visual
    // label and SR-announced label stay in lockstep. Sighted users can
    // click the setting-item-name div, which already proxies focus to the
    // input via Obsidian's setting-row click-handler.
    let findInputEl: HTMLInputElement | null = null;
    const findInputId = nextFindReplaceControlId("find-input");
    const findErrorId = nextFindReplaceControlId("find-err");
    const findSetting = new Setting(contentEl)
      .setName("Find (IUPAC pattern)")
      .addText((text) => {
        text.setPlaceholder("e.g. GAATTC or GCNNNNNNGC");
        text.inputEl.id = findInputId;
        text.inputEl.setAttribute("aria-label", "Find IUPAC pattern");
        text.inputEl.setAttribute("aria-describedby", findErrorId);
        text.inputEl.setAttribute("aria-invalid", "false");
        text.setValue(this.findText);
        text.onChange((v) => {
          this.findText = v.trim().toUpperCase();
          this.clearResults();
          // Clear any prior error association the moment the user edits the
          // field — they're correcting it, so the stale aria-invalid is
          // misleading.
          text.inputEl.setAttribute("aria-invalid", "false");
        });
        // Enter in the find input triggers Find — natural shortcut on top of
        // the modal-scoped Cmd+Enter (which also drives Replace post-find).
        text.inputEl.addEventListener("keydown", (ev) => {
          if (ev.key === "Enter" && !ev.metaKey && !ev.ctrlKey) {
            ev.preventDefault();
            void this.handleFind();
          }
        });
        this.focusInitialControl(text.inputEl);
        findInputEl = text.inputEl;
        this.findInputEl = text.inputEl;
      });
    // Promote the visual name div to a real <label> association — most
    // accessible-name calculation tools (and many SRs) will resolve the
    // label even though it's a div, because we explicitly link it via
    // aria-labelledby. Sighted users gain nothing here (Obsidian's setting
    // row already focuses the input on click) but SR users hear the field's
    // primary name and the helper description without the input depending
    // on the placeholder.
    const findNameEl = findSetting.settingEl.querySelector<HTMLElement>(".setting-item-name");
    if (findNameEl) {
      const nameId = nextFindReplaceControlId("find-label");
      findNameEl.id = nameId;
      if (findInputEl) {
        (findInputEl as HTMLInputElement).setAttribute("aria-labelledby", nameId);
      }
    }

    this.findErrorEl = contentEl.createEl("p", {
      cls: "molbio-find-replace-error",
      attr: { id: findErrorId, role: "alert", "aria-live": "assertive" },
    });
    this.findErrorEl.hide();

    // IUPAC ambiguity legend as a code-style aside. The
    // mono `<code>` block carries a faint background tint so the legend
    // visually reads as "reference material" rather than body text, and
    // the codes never break mid-token because each pair is whitespace-
    // joined in a single inline run. The wrapping <div> establishes the
    // muted label above the legend body.
    const iupacLegend = contentEl.createDiv({
      cls: "molbio-find-replace-iupac-legend",
      attr: {
        style: [
          "margin: 4px 0 12px 0",
          "font-size: var(--font-ui-smaller)",
          "color: var(--text-muted)",
        ].join("; "),
      },
    });
    iupacLegend.createSpan({
      text: "Ambiguity codes: ",
      attr: { style: "margin-right: 6px;" },
    });
    iupacLegend.createEl("code", {
      cls: "molbio-modal-hint-mono",
      text: "N=any · R=A|G · Y=C|T · W=A|T · S=C|G · K=G|T · M=A|C · B/D/H/V=not-A/C/G/T",
      attr: {
        style: [
          "display: inline-block",
          "padding: 3px 8px",
          "border-radius: 4px",
          "background: var(--background-secondary)",
          "color: var(--text-muted)",
          "font-family: var(--font-monospace)",
          "font-size: 0.95em",
          "line-height: 1.6",
          "word-spacing: 2px",
        ].join("; "),
      },
    });

    // ── Replace input ─────────────────────────────────────────────────────
    // Same aria-invalid + aria-describedby
    // + aria-labelledby pattern as the find input.
    let replaceInputEl: HTMLInputElement | null = null;
    const replaceInputId = nextFindReplaceControlId("replace-input");
    const replaceErrorId = nextFindReplaceControlId("replace-err");
    const replaceSetting = new Setting(contentEl)
      .setName("Replace with (ACGTN only)")
      .setDesc("Leave empty to delete matches.")
      .addText((text) => {
        text.setPlaceholder("e.g. GAATTC");
        text.inputEl.id = replaceInputId;
        text.inputEl.setAttribute("aria-label", "Replacement sequence");
        text.inputEl.setAttribute("aria-describedby", replaceErrorId);
        text.inputEl.setAttribute("aria-invalid", "false");
        text.setValue(this.replaceText);
        text.onChange((v) => {
          this.replaceText = v.trim().toUpperCase();
          // Clear stale aria-invalid the moment the user edits.
          text.inputEl.setAttribute("aria-invalid", "false");
        });
        // Enter in the replace input runs Find first (if no matches yet) or
        // opens the destructive confirm (if matches are already shown).
        text.inputEl.addEventListener("keydown", (ev) => {
          if (ev.key === "Enter" && !ev.metaKey && !ev.ctrlKey) {
            ev.preventDefault();
            if (this.lastMatches.length === 0) {
              void this.handleFind();
            } else {
              void this.handleReplaceAll();
            }
          }
        });
        replaceInputEl = text.inputEl;
        this.replaceInputEl = text.inputEl;
      });
    const replaceNameEl = replaceSetting.settingEl.querySelector<HTMLElement>(".setting-item-name");
    if (replaceNameEl) {
      const nameId = nextFindReplaceControlId("replace-label");
      replaceNameEl.id = nameId;
      if (replaceInputEl) {
        (replaceInputEl as HTMLInputElement).setAttribute("aria-labelledby", nameId);
      }
    }

    this.replaceErrorEl = contentEl.createEl("p", {
      cls: "molbio-find-replace-error",
      attr: { id: replaceErrorId, role: "alert", "aria-live": "assertive" },
    });
    this.replaceErrorEl.hide();

    // ── Options ───────────────────────────────────────────────────────────
    // In default Obsidian `.setting-item` rendering the
    // toggle floats right-center but the helper "Also search the reverse
    // complement…" would baseline-align to the toggle pill instead of
    // sitting under the primary label. Tweak the info column so the
    // label+help block is left-anchored vertically (align-self: center
    // for the toggle keeps it pinned to the label's cap-height; the
    // description inherits flex-flow naturally).
    const bothStrandsSetting = new Setting(contentEl)
      .setName("Match both strands")
      .addToggle((toggle) => {
        toggle.setValue(this.bothStrands);
        toggle.toggleEl.querySelector<HTMLInputElement>("input")?.setAttribute("aria-label", "Match both strands");
        toggle.onChange((v) => {
          this.bothStrands = v;
          this.clearResults();
        });
      });
    bothStrandsSetting.nameEl.tabIndex = -1;
    // Pin the toggle control to the first line of the label rather than the
    // description's last line, so the helper text sits under the label on a
    // two-line description.
    bothStrandsSetting.settingEl.addClass("molbio-find-replace-both-strands");
    bothStrandsSetting.controlEl?.addClass("molbio-find-replace-both-strands-control");

    // Show the full-sequence scope explicitly.
    contentEl.createEl("p", {
      cls: "molbio-find-replace-scope-label",
      text: "Scope: whole plasmid",
    });

    // ── Match count + find button ─────────────────────────────────────────
    // The "Find matches" button is a ghost button inline with the count
    // text, so the only filled primary action is the footer's "Replace all"
    // (a find button floating above the footer divider would conflict with the
    // footer's right-aligned "Cancel / Replace all"). The find button is a step
    // within the form, not a parallel modal-level CTA.
    const findRow = contentEl.createDiv({ cls: "molbio-find-replace-action-row" });
    // Display comes from the class, so the confirm step can hide this row.
    findRow.addClass("molbio-find-replace-find-row");
    // aria-live so SR users hear "12 matches found" when Find executes; this
    // is the only visible count surface, so polite + atomic is sufficient.
    this.matchCountEl = findRow.createEl("span", {
      cls: "molbio-find-replace-match-count",
      text: "",
      attr: {
        role: "status",
        "aria-live": "polite",
        "aria-atomic": "true",
        style: "flex: 1; color: var(--text-muted); font-size: var(--font-ui-small);",
      },
    });

    const findBtn = findRow.createEl("button", {
      cls: "molbio-find-replace-find-btn molbio-find-replace-find-btn--ghost",
      text: "Find matches",
    });
    // Ghost-button styling — outline only, no violet fill — so the modal's
    // primary visual weight is reserved for the footer "Replace all".
    findBtn.setAttribute(
      "style",
      [
        "padding: 4px 12px",
        "border-radius: 6px",
        "border: 1px solid var(--background-modifier-border)",
        "background: transparent",
        "color: var(--text-normal)",
        "cursor: pointer",
        "font-size: var(--font-ui-small)",
      ].join("; "),
    );
    findBtn.addEventListener("click", () => {
      void this.handleFind();
    });
    this.findBtn = findBtn;

    // ── Match list ────────────────────────────────────────────────────────
    this.matchListEl = contentEl.createDiv({
      cls: "molbio-find-replace-match-list",
      attr: { role: "region", "aria-label": "Match results" },
    });

    // ── Off-screen announcer for richer SR messages (replace summary, etc.) ─
    this.srAnnounceEl = contentEl.createEl("div", {
      cls: "molbio-sr-only",
      attr: { role: "status", "aria-live": "polite", "aria-atomic": "true" },
    });

    // ── Replace all + cancel buttons ──────────────────────────────────────
    new Setting(contentEl)
      .addButton((btn) =>
        btn.setButtonText("Cancel").onClick(() => this.close()),
      )
      .addButton((btn) => {
        btn.setButtonText("Replace all").setCta().setDisabled(true);
        btn.onClick(() => void this.handleReplaceAll());
        this.replaceAllBtn = btn;
      });

    // Cmd+Enter = Find if no results yet, else Replace all.
    this.scope.register(["Mod"], "Enter", () => {
      if (this.lastMatches.length === 0) {
        void this.handleFind();
      } else {
        void this.handleReplaceAll();
      }
      return false;
    });

    // ── Disable form inputs when there is no sequence ─────────────────────
    if (!this.plasmid.sequence) {
      if (findInputEl) (findInputEl as HTMLInputElement).disabled = true;
      if (replaceInputEl) (replaceInputEl as HTMLInputElement).disabled = true;
      findBtn.disabled = true;
      this.replaceAllBtn.setDisabled(true);
    }
  }

  onClose(): void {
    this.contentEl.empty();
    super.onClose();
  }

  // ── Find ────────────────────────────────────────────────────────────────

  private async handleFind(): Promise<void> {
    this.clearErrors();
    this.clearResults();

    if (!this.findText) {
      this.showFindError("Pattern is empty.");
      return;
    }
    if (!isValidIupac(this.findText)) {
      this.showFindError(`Pattern contains invalid characters. Only IUPAC codes are allowed (A C G T N R Y W S K M B D H V).`);
      return;
    }
    if (!this.plasmid.sequence) {
      this.showFindError("This plasmid has no sequence — cannot search.");
      return;
    }

    // Disable the find button + advertise the in-flight
    // state, then yield one frame so the browser actually paints the "Searching…"
    // count before the synchronous IUPAC scan blocks the main thread. Without
    // this, the click vanishes and the result line stays empty for 200-400 ms
    // on a 50 kbp plasmid — the user thinks the click was lost. The matchCountEl
    // already carries aria-live="polite" so SR users hear the update.
    this.findBtn.disabled = true;
    this.matchCountEl.setText("Searching…");
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

    let matches: IupacMatch[];
    try {
      matches = findIupacMatches(this.plasmid.sequence, this.findText, {
        bothStrands: this.bothStrands,
        circular: this.plasmid.topology === "circular",
        plasmidLength: this.plasmid.length,
      });
    } catch (err) {
      this.matchCountEl.setText("");
      this.showFindError(err instanceof Error ? err.message : String(err));
      return;
    } finally {
      // Re-enable the button on both success and failure paths so the
      // user can retry. renderMatchList overwrites the in-flight message
      // on the success path.
      this.findBtn.disabled = false;
    }

    this.lastMatches = matches;
    this.renderMatchList(matches);

    if (matches.length > 0 && this.plasmid.sequence) {
      this.replaceAllBtn.setDisabled(false);
    }
  }

  private renderMatchList(matches: IupacMatch[]): void {
    this.matchListEl.empty();

    if (matches.length === 0) {
      const emptyDiv = this.matchListEl.createDiv({ cls: "molbio-modal-empty-state" });
      emptyDiv.createEl("div", { cls: "molbio-modal-empty-state-title", text: "No matches found." });
      emptyDiv.createEl("div", { cls: "molbio-modal-empty-state-desc", text: "Try modifying your search pattern." });
      this.matchCountEl.setText("");
      // Echo to the sr-only region so SR users hear the result even if the
      // matchCount node is skipped over (live regions on inline spans are
      // less reliably announced by some screen readers).
      this.announce("No matches found.");
      return;
    }

    const countText =
      matches.length === 1
        ? "1 match"
        : `${matches.length.toLocaleString()} matches`;
    const fxCount = this.featuresAffectedCount(matches);
    const fxSuffix =
      fxCount === 0
        ? ""
        : fxCount === 1
          ? " in 1 annotated feature"
          : ` in ${fxCount} annotated features`;
    this.matchCountEl.setText(`${countText}${fxSuffix}`);
    this.announce(`${countText} found${fxSuffix}.`);

    const limit = 200; // Avoid flooding the DOM for very common patterns.
    const shown = matches.slice(0, limit);
    const ul = this.matchListEl.createEl("ul", { cls: "molbio-find-replace-hits" });
    for (const hit of shown) {
      const li = ul.createEl("li", { cls: "molbio-find-replace-hit" });
      const strandLabel = hit.strand === 1 ? "+" : "\u2212";
      const featureNames = this.featuresForHit(hit).map((feature) => feature.name);
      const reveal = li.createEl("button", {
        cls: "molbio-find-replace-hit-reveal",
        attr: { type: "button", "aria-label": `Reveal hit ${hit.start}..${hit.end}${featureNames.length ? ` in ${featureNames.join(", ")}` : ""}` },
      });
      reveal.createEl("span", {
        cls: "molbio-find-replace-hit-coords",
        text: `${hit.start}..${hit.end}`,
      });
      reveal.createEl("span", {
        cls: "molbio-find-replace-hit-strand",
        text: ` (${strandLabel})`,
      });
      reveal.createEl("code", {
        cls: "molbio-find-replace-hit-seq",
        text: hit.matchText,
      });
      if (featureNames.length) reveal.createEl("span", {
        cls: "molbio-find-replace-hit-feature",
        text: featureNames.join(", "),
      });
      reveal.addEventListener("click", () => {
        ul.querySelectorAll(".is-selected").forEach((item) => item.classList.remove("is-selected"));
        li.classList.add("is-selected");
        const startBp = hit.strand === 1 ? hit.start : hit.end;
        const endBp = hit.strand === 1 ? hit.end : hit.start;
        const modal = this.modalEl;
        const pane = this.findActiveSequencePane();
        if (modal && pane) {
          const paneRect = pane.getBoundingClientRect();
          const modalRect = modal.getBoundingClientRect();
          const side = window.innerWidth - paneRect.right >= modalRect.width + 16
            ? paneRect.right + 8
            : paneRect.left >= modalRect.width + 16
              ? paneRect.left - modalRect.width - 8
              : null;
          modal.addClass("molbio-find-replace-docked");
          modal.toggleClass("molbio-find-replace-docked--compact", side === null);
          // A resize pin leaves its own top behind; the docked class sets the top.
          modal.style.removeProperty("top");
          modal.style.left = side !== null
            ? `${side}px`
            : `${Math.max(8, (window.innerWidth - modalRect.width) / 2)}px`;
        }
        try {
          void Promise.resolve(this.onRevealMatch?.(startBp, endBp, modal?.getBoundingClientRect()))
            .catch((err) => notify.error("Reveal hit", err));
        } catch (err) {
          notify.error("Reveal hit", err);
        }
      });
      const replace = li.createEl("button", {
        cls: "molbio-find-replace-hit-replace",
        text: "Replace",
        attr: { type: "button", "aria-label": `Replace hit ${hit.start}..${hit.end}` },
      });
      replace.addEventListener("click", () => void this.handleReplaceOne(hit));
    }
    if (matches.length > limit) {
      this.matchListEl.createEl("p", {
        cls: "molbio-find-replace-truncated",
        text: `… and ${(matches.length - limit).toLocaleString()} more (not shown).`,
      });
    }
  }

  private featuresForHit(hit: IupacMatch): Feature[] {
    const length = this.plasmid.length;
    const intervals = (start: number, end: number): Array<[number, number]> =>
      start <= end ? [[start, end]] : [[start, length], [1, end]];
    const hitIntervals = intervals(hit.strand === 1 ? hit.start : hit.end, hit.strand === 1 ? hit.end : hit.start);
    return this.plasmid.features.filter((feature) =>
      intervals(feature.start, feature.end).some(([a, b]) =>
        hitIntervals.some(([c, d]) => a <= d && c <= b)));
  }

  private async handleReplaceOne(hit: IupacMatch): Promise<void> {
    this.clearErrors();
    if (!isValidReplacement(this.replaceText)) {
      this.showReplaceError("Replacement must contain only A, C, G, T, or N.");
      return;
    }
    const wrapsOrigin = hit.strand === 1 ? hit.start > hit.end : hit.start < hit.end;
    if (wrapsOrigin) {
      this.showReplaceError("Replace hit does not support origin-spanning matches. Choose a non-wrapping hit.");
      return;
    }
    const start = hit.strand === 1 ? hit.start : hit.end;
    const end = hit.strand === 1 ? hit.end : hit.start;
    const replacement = this.replaceText.toUpperCase();
    const topReplacement = hit.strand === 1
      ? replacement
      : reverseComplement(replacement);
    const directionNote = hit.strand === -1 ? " (reverse-complemented onto the stored strand)" : "";
    try {
      const reviewedMultipart = multipartReviewFingerprint(this.plasmid);
      const reviewed = previewSequenceEdit(this.plasmid, {
        intent: "replace", absStart: start, absEnd: end, replacement: topReplacement,
      });
      const multipartNote = reviewed.multipartChanges?.notices.length ? ` ${reviewed.multipartChanges.notices.join(" ")}` : "";
      const confirmed = await this.confirm(`Replace the ${hit.strand === -1 ? "reverse-strand " : ""}hit at ${start}..${end} with "${replacement || "(empty)"}"${directionNote}?${multipartNote}`, "Replace");
      if (!confirmed) return;
      let undoSnapshot: string | null = null;
      let expectedUndoSnapshot: string | null = null;
      let undoSourceSnapshot: string | null = null;
      let expectedSequenceAnchors: string | null = null;
      let committedPlasmid: Plasmid | null = null;
      let committedPreviews: SequenceEditPreview[] = [];
      await processNoteTextWithActivity(this.app, this.file, (source) => {
        const block = extractFirstPlasmidBlock(source);
        if (!block) throw new FindReplaceSourceDriftError(this.file.path, "the file no longer contains a plasmid block");
        const parsed = parsePlasmidBlock(block);
        if (!parsed.ok || !parsed.plasmid.sequence) {
          throw new FindReplaceSourceDriftError(this.file.path, "the plasmid sequence cannot be read");
        }
        const fresh = parsed.plasmid;
        if (multipartReviewFingerprint(fresh) !== reviewedMultipart) {
          throw new FindReplaceSourceDriftError(this.file.path, "the sequence or multipart annotations changed after confirmation was prepared");
        }
        const freshSequence = fresh.sequence;
        if (!freshSequence) throw new FindReplaceSourceDriftError(this.file.path, "the plasmid sequence cannot be read");
        if (fresh.length !== this.plasmid.length || !this.plasmid.sequence) {
          throw new FindReplaceSourceDriftError(this.file.path, "the sequence length changed");
        }
        const topSequence = (sequence: string): string => sequence.slice(start - 1, end);
        const current = topSequence(freshSequence);
        const stillMatches = findIupacMatches(freshSequence, this.findText, {
          bothStrands: this.bothStrands,
          circular: fresh.topology === "circular",
          plasmidLength: fresh.length,
        }).some((candidate) => candidate.start === hit.start && candidate.end === hit.end
          && candidate.strand === hit.strand && candidate.matchText.toUpperCase() === hit.matchText.toUpperCase());
        if (current !== topSequence(this.plasmid.sequence) || !stillMatches) {
          throw new FindReplaceSourceDriftError(this.file.path, `the hit at ${start}..${end} changed`);
        }
        const preview = previewSequenceEdit(fresh, {
          intent: "replace", absStart: start, absEnd: end, replacement: topReplacement,
        });
        committedPlasmid = preview.nextPlasmid;
        committedPreviews = [preview];
        const nextSource = applySequenceEditToSource(source, preview);
        undoSnapshot = block;
        expectedUndoSnapshot = extractPlasmidBlockBody(nextSource);
        undoSourceSnapshot = source;
        expectedSequenceAnchors = sequenceEditAnchorsFingerprint(nextSource);
        return { source: nextSource, value: null };
      }, {
        action: "edit",
        detail: `Replace hit ${start}..${end} with "${replacement || "(empty)"}"${hit.strand === -1 ? " (reverse strand)" : ""}${multipartNote}`,
        by: "user",
      });
      const pinDelta = followPinsThroughEdits(this.app, this.file.path, committedPreviews, this.plasmid.features);
      if (this.undoStack && undoSnapshot !== null && expectedUndoSnapshot !== null && undoSourceSnapshot !== null && expectedSequenceAnchors !== null) {
        this.undoStack.push(this.file.path, {
          ...(pinDelta ? { pinDelta } : {}),
          description: `Replace hit ${start}..${end}`,
          snapshot: undoSnapshot,
          expectedSnapshot: expectedUndoSnapshot,
          sequenceSourceSnapshot: undoSourceSnapshot,
          expectedSequenceAnchors,
          timestamp: new Date().toISOString(),
        });
      }
      notify.ok(`Replaced hit ${start}..${end}.${multipartNote}`);
      if (committedPlasmid) {
        this.plasmid = committedPlasmid;
        const info = this.contentEl?.querySelector<HTMLElement>(".molbio-find-replace-info");
        if (info && !info.classList.contains("molbio-find-replace-warn")) {
          info.textContent = `${this.plasmid.length.toLocaleString()} bp \u00b7 ${this.plasmid.topology}`;
        }
        this.lastMatches = findIupacMatches(this.plasmid.sequence!, this.findText, {
          bothStrands: this.bothStrands,
          circular: this.plasmid.topology === "circular",
          plasmidLength: this.plasmid.length,
        });
        this.renderMatchList(this.lastMatches);
        this.replaceAllBtn?.setDisabled(this.lastMatches.length === 0);
      }
      try {
        await this.onReplaced?.();
      } catch (error) {
        console.warn("[molbio] Could not restore sequence editor focus after replace", error);
      }
      this.findInputEl?.focus({ preventScroll: true });
    } catch (err) {
      if (err instanceof FindReplaceSourceDriftError) {
        notify.warn(`${err.message} No replacement was applied.`);
      } else notify.error("Replace hit", err);
    }
  }

  // ── Replace all ──────────────────────────────────────────────────────────

  private async handleReplaceAll(): Promise<void> {
    this.clearErrors();

    if (!this.findText) {
      this.showFindError("Pattern is empty.");
      return;
    }
    if (!isValidReplacement(this.replaceText)) {
      this.showReplaceError("Replacement must contain only A, C, G, T, or N. IUPAC ambiguity codes are not allowed in replacements.");
      return;
    }
    if (!this.plasmid.sequence) {
      this.showFindError("This plasmid has no sequence.");
      return;
    }

    try {
      const plan = buildIupacReplacementPlan(
        this.lastMatches,
        this.replaceText.toUpperCase(),
        this.bothStrands,
      );
      const reviewedMultipart = multipartReviewFingerprint(this.plasmid);
      const multipartNotices: string[] = [];
      if (this.plasmid.multipart) {
        let reviewed = this.plasmid;
        let delta = 0;
        for (const item of plan.replacements) {
          const preview = previewSequenceEdit(reviewed, {
            intent: "replace", absStart: item.start + delta, absEnd: item.end + delta, replacement: item.replacement,
          });
          multipartNotices.push(...(preview.multipartChanges?.notices ?? []));
          reviewed = preview.nextPlasmid;
          delta += preview.delta;
        }
      }
      const multipartNote = multipartNotices.length ? ` ${[...new Set(multipartNotices)].join(" ")}` : "";
      const plannedMatches = plan.replacements.map((item) => ({
        ...item.match,
        start: item.start,
        end: item.end,
        strand: 1 as const,
      }));
      const undoKey = isMacOS() ? "Cmd+Z" : "Ctrl+Z";
      const fxCount = this.featuresAffectedCount(plannedMatches);
      const lengthNote = ` Net length change: ${plan.netLengthChange > 0 ? "+" : ""}${plan.netLengthChange} bp.`;
      const featuresNote =
        fxCount === 0
          ? ""
          : ` ${fxCount === 1 ? "1 annotated feature overlaps" : `${fxCount} annotated features overlap`} the planned hits; single-edit trimming and replacement rules apply.`;
      // only what applies to this plan. The strand rule always shows: it says what is not replaced.
      const exclusions = [
        this.bothStrands ? "Reverse-strand hits are replaced with the reverse complement on the stored strand." : "Forward strand only.",
        plan.skippedOrigin > 0 ? `${plan.skippedOrigin} origin-spanning hit${plan.skippedOrigin === 1 ? "" : "s"} skipped.` : "",
        plan.skippedOverlap > 0 ? `${plan.skippedOverlap} overlapping hit${plan.skippedOverlap === 1 ? "" : "s"} skipped.` : "",
      ].filter(Boolean).map((note) => ` ${note}`).join("");
      const message =
        `Replace ${plan.replacements.length.toLocaleString()} occurrence${plan.replacements.length === 1 ? "" : "s"} of "${this.findText}" with "${this.replaceText || "(empty)"}"?` +
        exclusions +
        lengthNote +
        featuresNote +
        multipartNote +
        ` Undo with ${undoKey}.`;

      const confirmed = await this.confirm(message);
      if (!confirmed) return;
      if (plan.replacements.length === 0) {
        notify.warn("No non-overlapping, non-origin hits are available to replace.");
        return;
      }

      const replaceCount = plan.replacements.length;
      const collectedWarnings: string[] = [];
      let committedPreviews: SequenceEditPreview[] = [];
      let undoSnapshot: string | null = null;
      let expectedUndoSnapshot: string | null = null;
      let undoSourceSnapshot: string | null = null;
      let expectedSequenceAnchors: string | null = null;
      await processNoteTextWithActivity(this.app, this.file, (source) => {
        const block = extractFirstPlasmidBlock(source);
        if (!block) {
          throw new FindReplaceSourceDriftError(
            this.file.path,
            "the file no longer contains a plasmid block",
          );
        }
        const parseResult = parsePlasmidBlock(block);
        if (!parseResult.ok) {
          throw new FindReplaceSourceDriftError(
            this.file.path,
            `plasmid block parse error: ${parseResult.errors.map((e) => e.message).join("; ")}`,
          );
        }
        const fresh = parseResult.plasmid;
        if (multipartReviewFingerprint(fresh) !== reviewedMultipart) {
          throw new FindReplaceSourceDriftError(this.file.path, "the sequence or multipart annotations changed after confirmation was prepared");
        }
        if (!fresh.sequence) {
          throw new FindReplaceSourceDriftError(
            this.file.path,
            "the plasmid no longer has a sequence",
          );
        }
        if (fresh.length !== this.plasmid.length || fresh.sequence !== this.plasmid.sequence) {
          throw new FindReplaceSourceDriftError(
            this.file.path,
            "the sequence changed after the replacement plan was prepared",
          );
        }

        let updated = fresh;
        const previews = [];
        let cumulativeDelta = 0;
        for (const item of plan.replacements) {
          const start = item.start + cumulativeDelta;
          const end = item.end + cumulativeDelta;
          const preview = previewSequenceEdit(updated, {
            intent: "replace",
            absStart: start,
            absEnd: end,
            replacement: item.replacement,
          });
          collectedWarnings.push(...preview.deletedFeatureNames);
          previews.push(preview);
          updated = preview.nextPlasmid;
          cumulativeDelta += preview.delta;
        }
        const nextSource = applySequenceEditPreviewsToSource(source, previews);
        committedPreviews = previews;
        undoSnapshot = extractPlasmidBlockBody(source);
        expectedUndoSnapshot = extractPlasmidBlockBody(nextSource);
        undoSourceSnapshot = source;
        expectedSequenceAnchors = sequenceEditAnchorsFingerprint(nextSource);
        return {
          source: nextSource,
          value: { replaceCount, newLength: updated.length },
        };
      }, (result) => ({
        action: "edit",
        detail: `Find and replace "${this.findText}" → "${this.replaceText}" (${result.replaceCount} occurrence(s); net ${plan.netLengthChange >= 0 ? "+" : ""}${plan.netLengthChange} bp)${multipartNote}`,
        by: "user",
      }));

      // Record only after the atomic write succeeds. `expectedSnapshot`
      // prevents a later undo from erasing a user/agent edit made afterward.
      const pinDelta = followPinsThroughEdits(this.app, this.file.path, committedPreviews, this.plasmid.features);
      if (this.undoStack && undoSnapshot !== null && expectedUndoSnapshot !== null && undoSourceSnapshot !== null && expectedSequenceAnchors !== null) {
        this.undoStack.push(this.file.path, {
          ...(pinDelta ? { pinDelta } : {}),
          description: `Find/replace "${this.findText}" -> "${this.replaceText}" (${replaceCount} occurrence${replaceCount === 1 ? "" : "s"})`,
          snapshot: undoSnapshot,
          expectedSnapshot: expectedUndoSnapshot,
          sequenceSourceSnapshot: undoSourceSnapshot,
          expectedSequenceAnchors,
          timestamp: new Date().toISOString(),
        });
      }

      // Warnings about removed features are surfaced after the atomic
      // write completes so the user sees them even if the modal closes
      // immediately. (We collect inside the callback because it runs
      // synchronously w.r.t. the vault layer and we can't await Notices
      // mid-callback without breaking atomicity.)
      if (collectedWarnings.length > 0) {
        notify.warn(`Some replaced sequence removed fully covered features: ${[...new Set(collectedWarnings)].join(", ")}`);
      }

      // The success notice survives the modal closing and includes the reviewed disclosure.
      const noticeMsg = `Replaced ${replaceCount.toLocaleString()} occurrence${replaceCount === 1 ? "" : "s"} of "${this.findText}" (${plan.netLengthChange >= 0 ? "+" : ""}${plan.netLengthChange} bp). Undo with ${undoKey}.${multipartNote}`;
      notify.ok(noticeMsg);
      this.announce(noticeMsg);
      this.close();
      try {
        await this.onReplaced?.();
      } catch (error) {
        console.warn("[molbio] Could not restore sequence editor focus after replace-all", error);
      }
    } catch (err) {
      // translate the source-drift sentinel into a
      // user-meaningful notice. The atomic write has already aborted so the
      // file is intact; the user just needs to close + reopen this modal
      // against the fresh sequence.
      if (err instanceof FindReplaceSourceDriftError) {
        notify.warn(
          `Sequence changed externally — your replace was not applied. ${err.detail}. Close and reopen Find and Replace.`,
        );
        this.close();
      } else {
        notify.error("Replace", err);
      }
    }
  }

  // ── UI helpers ────────────────────────────────────────────────────────────

  /**
   * Count how many of the plasmid's annotated features overlap at least one
   * of the given matches. Used to surface "N features overlap" in the confirm
   * dialog so users understand which annotations are at risk before commit.
   *
   * Overlap semantics: [feature.start, feature.end] vs [match.start, match.end]
   * inclusive on both ends. Ignores strand. Wrap-around features (start > end)
   * are treated as two intervals; matches with start > end (origin-wrap hits)
   * are likewise treated as two intervals.
   */
  private featuresAffectedCount(matches: IupacMatch[]): number {
    if (matches.length === 0 || this.plasmid.features.length === 0) return 0;

    const seqLen = this.plasmid.length;
    const matchRanges: Array<[number, number]> = [];
    for (const m of matches) {
      const start = m.strand === -1 ? m.end : m.start;
      const end = m.strand === -1 ? m.start : m.end;
      if (start <= end) {
        matchRanges.push([start, end]);
      } else {
        matchRanges.push([start, seqLen], [1, end]);
      }
    }

    // Merge origin-split hit intervals once into sorted disjoint ranges so each
    // feature segment can test overlap in O(log H).
    matchRanges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const merged: Array<[number, number]> = [];
    for (const [ms, me] of matchRanges) {
      const last = merged[merged.length - 1];
      if (last && ms <= last[1]) {
        if (me > last[1]) last[1] = me;
      } else {
        merged.push([ms, me]);
      }
    }

    const overlapsMerged = (fs: number, fe: number): boolean => {
      let lo = 0;
      let hi = merged.length - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >>> 1;
        const [ms, me] = merged[mid];
        if (me < fs) lo = mid + 1;
        else if (ms > fe) hi = mid - 1;
        else return true;
      }
      return false;
    };

    let count = 0;
    for (const f of this.plasmid.features) {
      if (f.start <= f.end) {
        if (overlapsMerged(f.start, f.end)) count++;
      } else if (overlapsMerged(f.start, seqLen) || overlapsMerged(1, f.end)) {
        count++;
      }
    }
    return count;
  }

  /** Push a message into the sr-only live region. */
  protected announce(message: string): void {
    if (!this.srAnnounceEl) return;
    // Toggle the text to ensure SR re-reads even when the message is identical
    // to the previous one (matters when re-running Find with the same input).
    this.srAnnounceEl.setText("");
    // Double-rAF defer: single rAF can race the empty→text transition under
    // NVDA / VoiceOver (~16ms window). The first rAF lets the DOM commit the
    // empty state; the second guarantees the next paint sees the new text as
    // a fresh mutation, which is what triggers the SR re-read reliably.
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        if (this.srAnnounceEl) this.srAnnounceEl.setText(message);
      });
    });
  }

  private findActiveSequencePane(): HTMLElement | null {
    const doc = this.modalEl?.ownerDocument ?? document;
    const workspace = (this.app as App & {
      workspace?: {
        getMostRecentLeaf?: () => { view?: unknown } | null;
        getLeavesOfType?: (type: string) => Array<{ view?: unknown }>;
      };
    })?.workspace;
    const paneOf = (view: unknown): HTMLElement | null => {
      if (!view || typeof view !== "object") return null;
      const candidate = view as { contentEl?: HTMLElement; containerEl?: HTMLElement };
      const root = candidate.contentEl ?? candidate.containerEl ?? null;
      if (!root) return null;
      return root.querySelector<HTMLElement>(".molbio-molecular-workbench-tab-panel.is-active .molbio-seq-container")
        ?? root.querySelector<HTMLElement>(".molbio-seq-container")
        ?? null;
    };
    const fileOf = (view: unknown): string | null => {
      if (!view || typeof view !== "object") return null;
      const candidate = view as {
        getCurrentFile?: () => { path?: string } | null;
        getState?: () => { file?: unknown };
      };
      const current = candidate.getCurrentFile?.()?.path;
      if (typeof current === "string") return current;
      const stateFile = candidate.getState?.()?.file;
      return typeof stateFile === "string" ? stateFile : null;
    };
    const activeView = focusedView(this.app) ?? workspace?.getMostRecentLeaf?.()?.view ?? null;
    const activePane = paneOf(activeView);
    if (activePane && (!this.file?.path || fileOf(activeView) === this.file.path)) {
      return activePane;
    }
    const leaves = workspace?.getLeavesOfType?.("molbio-molecular-workbench") ?? [];
    const matchingLeaf = leaves.find((leaf) => fileOf(leaf?.view) === this.file?.path);
    const matchingPane = paneOf(matchingLeaf?.view);
    if (matchingPane) return matchingPane;
    if (activePane) return activePane;
    for (const leaf of leaves) {
      const pane = paneOf(leaf?.view);
      if (pane) return pane;
    }
    return doc.querySelector<HTMLElement>(".molbio-seq-container");
  }

  private clearResults(): void {
    this.lastMatches = [];
    this.matchListEl.empty();
    this.matchCountEl.setText("");
    if (this.replaceAllBtn) {
      this.replaceAllBtn.setDisabled(true);
    }
  }

  private clearErrors(): void {
    this.findErrorEl.hide();
    this.findErrorEl.setText("");
    this.replaceErrorEl.hide();
    this.replaceErrorEl.setText("");
    // Reset aria-invalid on both inputs so
    // a previous failure doesn't leave a stale invalid state on a field the
    // user has since corrected. The error messages remain pointed at by
    // aria-describedby, but the input itself is announced as valid again.
    if (this.findInputEl) this.findInputEl.setAttribute("aria-invalid", "false");
    if (this.replaceInputEl) this.replaceInputEl.setAttribute("aria-invalid", "false");
  }

  private showFindError(msg: string): void {
    this.findErrorEl.setText(msg);
    this.findErrorEl.show();
    if (this.findInputEl) this.findInputEl.setAttribute("aria-invalid", "true");
  }

  private showReplaceError(msg: string): void {
    this.replaceErrorEl.setText(msg);
    this.replaceErrorEl.show();
    if (this.replaceInputEl) this.replaceInputEl.setAttribute("aria-invalid", "true");
  }

  /**
   * Destructive-op confirm overlay. Implemented as a role="alertdialog" so
   * screen readers announce the message and the two-button choice; focus is
   * trapped between the buttons while the overlay is up, Esc and Enter map
   * to Cancel/OK respectively. This gives screen-reader users a confirm/preview
   * announcement after Find.
   */
  private async confirm(message: string, actionLabel = "Replace all"): Promise<boolean> {
    return new Promise((resolve) => {
      // Hide parent modal siblings from assistive tech so the alertdialog is
      // the only thing AT sees while the overlay is up. Without this, VoiceOver
      // announces "dialog inside dialog" because both nodes carry aria-modal.
      // We snapshot prior aria-hidden values so we can faithfully restore them
      // on close (some siblings may legitimately have aria-hidden="false" or a
      // pre-existing aria-hidden="true").
      const siblings = Array.from(this.contentEl.children) as HTMLElement[];
      const priorAriaHidden = new Map<HTMLElement, string | null>();
      for (const sib of siblings) {
        priorAriaHidden.set(sib, sib.getAttribute("aria-hidden"));
        sib.setAttribute("aria-hidden", "true");
      }

      const overlay = this.contentEl.createDiv({
        cls: "molbio-find-replace-confirm-overlay",
        attr: {
          role: "alertdialog",
          "aria-modal": "true",
          "aria-labelledby": "molbio-fr-confirm-title",
          "aria-describedby": "molbio-fr-confirm-msg",
        },
      });
      this.contentEl.classList.add("is-confirming");
      // The overlay itself must NOT be hidden by the sibling sweep above —
      // createDiv runs after the snapshot so it is naturally excluded.
      // Visually-hidden title so the alertdialog has an accessible name.
      overlay.createEl("h2", {
        cls: "molbio-sr-only",
        text: `Confirm ${actionLabel.toLowerCase()}`,
        attr: { id: "molbio-fr-confirm-title" },
      });
      overlay.createEl("p", {
        cls: "molbio-find-replace-confirm-msg",
        text: message,
        attr: { id: "molbio-fr-confirm-msg" },
      });
      const btnRow = overlay.createDiv({ cls: "molbio-find-replace-confirm-btns" });
      const cancelBtn = btnRow.createEl("button", { text: "Cancel" });
      const okBtn = btnRow.createEl("button", {
        text: actionLabel,
        cls: "molbio-find-replace-confirm-ok",
      });

      // Tracked active button — updated on every focus event. Using
      // document.activeElement at keydown time is unreliable when an SR
      // virtual cursor briefly leaves both buttons (e.g. cursor visits the
      // message between Tab presses), which can cause Enter to dispatch on
      // a stale "Cancel" choice when the user actually intended "Replace".
      let activeBtn: HTMLButtonElement = cancelBtn;
      cancelBtn.addEventListener("focus", () => {
        activeBtn = cancelBtn;
      });
      okBtn.addEventListener("focus", () => {
        activeBtn = okBtn;
      });

      const finish = (ok: boolean) => {
        overlay.removeEventListener("keydown", onKey, true);
        // Restore parent modal siblings before removing the overlay so AT
        // can observe the modal contents re-appear in the correct order.
        // .get() is typed as string | null | undefined; we only set null|string,
        // but undefined would mean the sib was added after snapshot — in that
        // (impossible-here) case strip aria-hidden rather than coerce.
        for (const sib of siblings) {
          const prior = priorAriaHidden.get(sib);
          if (prior == null) sib.removeAttribute("aria-hidden");
          else sib.setAttribute("aria-hidden", prior);
        }
        overlay.remove();
        this.contentEl.classList.remove("is-confirming");
        resolve(ok);
      };
      cancelBtn.addEventListener("click", () => finish(false));
      okBtn.addEventListener("click", () => finish(true));

      // Capture-phase key handler at the overlay root so the modal scope's
      // Cmd+Enter (which would re-run Replace) cannot reach us while the
      // confirm is up — we explicitly want Esc=Cancel and Enter=OK only.
      const onKey = (ev: KeyboardEvent) => {
        if (ev.key === "Escape") {
          ev.preventDefault();
          ev.stopPropagation();
          finish(false);
        } else if (ev.key === "Enter") {
          // Activate the tracked button — see activeBtn comment above for
          // why we don't read document.activeElement here.
          ev.preventDefault();
          ev.stopPropagation();
          finish(activeBtn === okBtn);
        } else if (ev.key === "Tab") {
          // Focus trap: keep Tab/Shift+Tab inside the two buttons. Use the
          // tracked active button so we don't rely on document.activeElement
          // (which may be stale or pointing outside the overlay).
          ev.preventDefault();
          ev.stopPropagation();
          if (ev.shiftKey) {
            if (activeBtn === cancelBtn) okBtn.focus();
            else cancelBtn.focus();
          } else {
            if (activeBtn === okBtn) cancelBtn.focus();
            else okBtn.focus();
          }
        }
      };
      overlay.addEventListener("keydown", onKey, true);

      // Default focus on Cancel — safer default for a destructive op. User
      // must intentionally Tab to "Replace all" or press Enter to confirm.
      // Mount focus synchronously so SR cursor lands on the Cancel button
      // immediately (no rAF gap where focus is in limbo).
      cancelBtn.focus();
      activeBtn = cancelBtn;
    });
  }
}
