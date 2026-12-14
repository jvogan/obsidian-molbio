/**
 * bio-result-modal.ts — Reusable modal for displaying sequence analysis
 * results (translations, subsequences, etc.).
 *
 * Short output (a number, a single word) goes through a Notice toast.
 * Anything multi-line or longer than ~80 chars opens this modal so the
 * user can read and copy the full result.
 *
 * Features:
 *   - Title + subtitle (e.g. "Translation · lacI · 361 aa")
 *   - Monospace content box, read-only, word-wrapped
 *   - Copy-to-clipboard button + Close button
 *   - Cmd/Ctrl+Enter copies and closes
 */

import { App } from "obsidian";
import { MolBioModal } from "./molbio-modal";
import { notify } from "../util/notify";
import { copyStandaloneExport } from "../standalone-export-privacy";

// Process-local sequence for unique element ids on each modal instance so
// aria-describedby / aria-labelledby references stay stable across multiple
// stacked result modals.
let BIO_RESULT_ID_SEQ = 0;

export interface BioResultModalOptions {
  app: App;
  title: string;
  subtitle?: string;
  /** The subtitle's long form (rules, strand, base count): its tooltip and description. */
  subtitleDetail?: string;
  content: string;
  /** Capture the result's sources, independent of later active-note changes. */
  sourcePaths?: readonly string[];
  /** Preserve the captured privacy of a result if the source is later reclassified. */
  sourcePrivate?: boolean;
  /** Bound mounted output while retaining the complete result for copy and save. */
  previewChars?: number;
  /** Optional single-character grouping (e.g., 10) for formatted display of long sequences. */
  groupEvery?: number;
  /** Optional secondary actions, e.g. create a durable derivative note. */
  extraActions?: Array<{
    label: string;
    cta?: boolean;
    onClick: (button: HTMLButtonElement) => void | Promise<void>;
  }>;
}

export class BioResultModal extends MolBioModal {
  private readonly bodyContent: string;
  private readonly sourcePaths: readonly string[];
  private readonly sourcePrivate: boolean;
  private readonly previewChars: number | undefined;
  private readonly subtitleText: string | undefined;
  private readonly subtitleDetail: string | undefined;
  private readonly groupEvery: number | undefined;
  private readonly extraActions: NonNullable<BioResultModalOptions["extraActions"]>;

  constructor(opts: BioResultModalOptions) {
    super(opts.app, { title: opts.title });
    this.bodyContent = opts.content;
    const active = opts.app.workspace?.getActiveFile?.();
    this.sourcePaths = [...(opts.sourcePaths ?? (active ? [active.path] : []))];
    this.sourcePrivate = opts.sourcePrivate ?? false;
    this.previewChars = opts.previewChars;
    this.subtitleText = opts.subtitle;
    this.subtitleDetail = opts.subtitleDetail;
    this.groupEvery = opts.groupEvery;
    this.extraActions = opts.extraActions ?? [];
  }

  onOpen(): void {
    super.onOpen();
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("molbio-bio-result-modal");

    // Stable ids so the result body can advertise its label (subtitle) and
    // hint copy (keyboard shortcut) to assistive tech.
    const bodyId = `molbio-bio-result-body-${++BIO_RESULT_ID_SEQ}`;
    const hintId = `${bodyId}-hint`;
    const subtitleId = `${bodyId}-subtitle`;

    if (this.subtitleText) {
      const subtitle = contentEl.createEl("div", {
        cls: "molbio-bio-result-subtitle",
        text: this.subtitleText,
        attr: { id: subtitleId },
      });
      if (this.subtitleDetail) {
        // The full line sits in a fold under the short one, not in a hover title (workflow dialogs
        // carry no native tooltips). It reuses the Tm method fold's look.
        const detail = contentEl.createEl("details", { cls: "molbio-primer-tm-method molbio-bio-result-detail" });
        detail.createEl("summary", { text: "Details" });
        detail.createEl("p", { text: this.subtitleDetail });
      }
    }

    // Display content — group into blocks for readability on long sequences.
    const truncated = this.previewChars !== undefined && this.bodyContent.length > this.previewChars;
    const preview = truncated
      ? this.bodyContent.slice(0, this.previewChars).replace(/[\uD800-\uDBFF]$/, "")
      : this.bodyContent;
    const display = this.groupEvery && this.groupEvery > 0
      ? formatGrouped(preview, this.groupEvery)
      : preview;

    const pre = contentEl.createEl("pre", { cls: "molbio-bio-result-body" });
    pre.id = bodyId;
    pre.textContent = display;
    // SR a11y: surface the result region as a focusable, named landmark so
    // keyboard-only users hear "result" rather than landing on an anonymous
    // <pre>. The describedby chain pulls the subtitle (when present) plus
    // the keyboard-shortcut hint so context is announced once.
    pre.setAttribute("tabindex", "0");
    pre.setAttribute("role", "region");
    pre.setAttribute("aria-label", "Result");
    const describedBy: string[] = [];
    if (this.subtitleText) describedBy.push(subtitleId);
    describedBy.push(hintId);
    pre.setAttribute("aria-describedby", describedBy.join(" "));

    // Visible hint so sighted + SR users learn the Cmd/Ctrl+Enter shortcut
    // and have a sane manual-copy path when the clipboard API is blocked.
    contentEl.createEl("div", {
      cls: "molbio-bio-result-hint",
      text: truncated
        ? "Preview only. Cmd/Ctrl+Enter copies all and closes."
        : "Cmd/Ctrl+Enter copies and closes.",
      attr: { id: hintId },
    });

    // Button row.
    const btnRow = contentEl.createDiv({ cls: "molbio-bio-result-buttons" });

    for (const action of this.extraActions) {
      const actionBtn = btnRow.createEl("button", {
        text: action.label,
        cls: action.cta ? "mod-cta" : "",
        attr: { type: "button" },
      });
      actionBtn.addEventListener("click", () => {
        void Promise.resolve().then(() => action.onClick(actionBtn)).catch((err) => {
          notify.error(action.label, err);
        });
      });
    }

    const copyBtn = btnRow.createEl("button", {
      text: "Copy to clipboard",
      cls: this.extraActions.length === 0 ? "mod-cta" : "",
      attr: { type: "button" },
    });
    copyBtn.addEventListener("click", () => {
      this.copyAndNotify();
    });

    const closeBtn = btnRow.createEl("button", {
      text: "Close",
      attr: { type: "button" },
    });
    closeBtn.addEventListener("click", () => this.close());

    // Cmd+Enter = copy + close
    this.scope.register(["Mod"], "Enter", () => {
      this.copyAndNotify();
      this.close();
      return false;
    });
  }

  onClose(): void {
    this.contentEl.empty();
    super.onClose();
  }

  private copyAndNotify(): void {
    if (typeof navigator !== "undefined" && typeof navigator.clipboard?.writeText === "function") {
      void copyStandaloneExport(this.app, this.bodyContent, this.sourcePaths, this.sourcePrivate)
        .then(() => notify.ok("Copied to clipboard"))
        .catch(() => notify.copyFailed("manual"));
    } else {
      notify.copyFailed("no-api");
    }
  }
}

/**
 * Format a long string by inserting a space every `n` chars and a newline
 * every 60 chars (6 groups of 10 by default). Makes translations and long
 * subsequences much easier to read.
 */
function formatGrouped(text: string, n: number): string {
  if (n <= 0 || text.length <= n) return text;
  const groups: string[] = [];
  for (let i = 0; i < text.length; i += n) {
    groups.push(text.slice(i, i + n));
  }
  // Join groups with spaces, wrap lines every 6 groups.
  const lines: string[] = [];
  for (let i = 0; i < groups.length; i += 6) {
    lines.push(groups.slice(i, i + 6).join(" "));
  }
  return lines.join("\n");
}
