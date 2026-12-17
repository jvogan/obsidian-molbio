/** Review accepted Sanger alignments and save their measured scope. */

import { App } from "obsidian";
import { MolBioModal } from "../molbio-modal";
import { confirmDialog } from "../modal-utils";
import { sangerCoveragePercent, type SangerVerificationGate } from "./sanger-verification";
import { reviewedFeatureKey, parseSangerDifferenceKey, parseSangerReviewedSpan, sangerDifferenceInSpan, type SangerDifferenceDecision, type SangerReviewedSpan, type SangerReviewedFeature } from "../../plasmid/identity";

export const SANGER_VERIFICATION_REVIEW_TITLE = "Review alignment";
export const SANGER_VERIFICATION_CONFIRM_TEXT = "Save review";
/** Initial number of in-scope differences shown before expanding the list. */
export const SANGER_REVIEW_MAX_DECISION_ROWS = 50;

/** "Reference 716: T to A", "Reference 716: T deleted", "After reference 715: AA inserted". */
export function describeSangerDifference(key: string): string {
  const parsed = parseSangerDifferenceKey(key);
  if (!parsed) return key;
  if (parsed.kind === "insertion") return `Insertion after ${parsed.position} (+${parsed.readAllele})`;
  if (parsed.kind === "deletion") return `Reference ${parsed.position}: ${parsed.referenceAllele} deleted`;
  return `Reference ${parsed.position}: ${parsed.referenceAllele} to ${parsed.readAllele}`;
}

export interface SangerVerificationReviewModel {
  title: string;
  explanation: string;
  warnings: string[];
  metrics: Array<{ label: string; value: string }>;
  scopeSummary: string;
  verdict: string;
}

function sentenceCase(reason: string): string {
  const trimmed = reason.trim();
  if (!trimmed) return "";
  const capitalized = trimmed[0].toUpperCase() + trimmed.slice(1);
  return /[.!?]$/.test(capitalized) ? capitalized : `${capitalized}.`;
}

/**
 * Pure copy model used by the modal and its fixture-backed tests. Keeping
 * evidence math in `assessSangerVerification()` avoids UI-only reinterpretation.
 */
export function buildSangerVerificationReviewModel(
  gate: SangerVerificationGate,
): SangerVerificationReviewModel {
  // Whole-reference coverage is said once, by the scope summary ("330 of 815 bp at Q20+");
  // a span's coverage has no other line, so it keeps its figure.
  return {
    title: SANGER_VERIFICATION_REVIEW_TITLE,
    explanation: "Save the measured scope and findings.",
    warnings: gate.warningReasons.map(sentenceCase).filter(Boolean),
    metrics: [
      ...(gate.ambiguousPlacementReads?.length ? [{ label: "Ambiguous placement (excluded)", value: gate.ambiguousPlacementReads.join(", ") }] : []),
      { label: "Evidence reads", value: String(gate.accepted) },
      { label: "Evidence bases", value: `${gate.informativeBases.toLocaleString()} bp` },
      ...(gate.reviewedSpan ? [{
        label: `Coverage of ${gate.reviewedSpan.start}–${gate.reviewedSpan.end}`,
        value: sangerCoveragePercent(gate.templateCoverage),
      }] : []),
    ],
    scopeSummary: gate.scopeSummary,
    verdict: `Verdict: ${gate.verdictLabel}`,
  };
}

export interface SangerVerificationReviewModalOptions {
  topology?: "linear" | "circular";
  app: App;
  gate: SangerVerificationGate;
  onDecision: (confirmed: boolean) => void;
  /** Recompute the verdict for the scientist's current decisions and reviewed span. */
  reassess?: (decisions: SangerDifferenceDecision[], span: SangerReviewedSpan | null, feature?: SangerReviewedFeature | null) => SangerVerificationGate;
  /** Receives the decisions and reviewed span just before a confirmed save. */
  onDecisions?: (decisions: SangerDifferenceDecision[], span: SangerReviewedSpan | null, feature?: SangerReviewedFeature | null) => void;
  /** Spans the scientist can review; shown as a select when there is a choice. */
  spanChoices?: Array<{ label: string; span: SangerReviewedSpan | null; feature?: SangerReviewedFeature }>;
  /** Every difference in accepted reads, so a wider span can still be decided. */
  differenceSites?: SangerVerificationGate["differenceSites"];
}

/** Each dialog's element ids carry its own number, so two open reviews never share an id. */
let reviewModalCounter = 0;

export class SangerVerificationReviewModal extends MolBioModal {
  private readonly uid = `molbio-smsa-verification-review-${++reviewModalCounter}`;
  /** The decisions and span as the dialog opened, to tell whether Cancel would throw work away. */
  private readonly openedWith: string;
  private confirmingDiscard = false;
  private model: SangerVerificationReviewModel;
  private readonly onDecision: (confirmed: boolean) => void;
  private gate: SangerVerificationGate;
  private readonly reassess?: SangerVerificationReviewModalOptions["reassess"];
  private readonly onDecisions?: SangerVerificationReviewModalOptions["onDecisions"];
  private readonly spanChoices: NonNullable<SangerVerificationReviewModalOptions["spanChoices"]>;
  private readonly sites: SangerVerificationGate["differenceSites"];
  private readonly decisions = new Map<string, SangerDifferenceDecision>();
  private span: SangerReviewedSpan | null;
  private feature: SangerReviewedFeature | null;
  private readonly topology: "linear" | "circular";
  private spanValid = true;
  private confirmBtn: HTMLButtonElement | null = null;
  private settled = false;
  private footerEl: HTMLElement | null = null;

  private readonly handleKeydown = (event: KeyboardEvent): void => {
    if (event.isComposing) return;
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      this.confirmBtn?.click();
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      void this.requestCancel();
      return;
    }
    if (
      event.key !== "Enter"
      || event.metaKey
      || event.ctrlKey
      || event.altKey
      || event.shiftKey
    ) {
      return;
    }

    // Leave Enter in scope inputs to their native editing behavior.
    const target = event.target as Element | null;
    const button = target?.closest<HTMLButtonElement>("button");
    if (button) {
      event.preventDefault();
      event.stopPropagation();
      button.click();
      return;
    }
  };

  constructor(opts: SangerVerificationReviewModalOptions) {
    super(opts.app, {
      title: SANGER_VERIFICATION_REVIEW_TITLE,
      size: "md",
    });
    this.model = buildSangerVerificationReviewModel(opts.gate);
    this.onDecision = opts.onDecision;
    this.gate = opts.gate;
    this.topology = opts.topology ?? "linear";
    this.reassess = opts.reassess;
    this.onDecisions = opts.onDecisions;
    this.spanChoices = opts.spanChoices ?? [];
    this.sites = opts.differenceSites ?? opts.gate.differenceSites ?? [];
    this.feature = opts.gate.reviewedFeature ?? null;
    this.span = opts.gate.reviewedSpan ?? null;
    for (const decision of opts.gate.decisions ?? []) this.decisions.set(decision.key, { ...decision });
    this.openedWith = this.decisionState();
  }

  /** The decisions, their reasons and the span, in one comparable string. */
  private decisionState(): string {
    return JSON.stringify([
      this.feature, this.span ? `${this.span.start}..${this.span.end}` : "",
      [...this.decisions.values()].map((d) => [d.key, d.decision, d.reason ?? ""]).sort(),
    ]);
  }

  /** Cancel, Escape and the close button ask before throwing away decisions made here. */
  private async requestCancel(): Promise<void> {
    if (this.settled || this.confirmingDiscard) return;
    if (this.decisionState() !== this.openedWith) {
      this.confirmingDiscard = true;
      try {
        const discard = await confirmDialog(this.app, {
          title: "Discard your decisions?",
          message: "Closing discards your unsaved Accept, Reject, and Read error decisions.",
          confirmText: "Discard decisions",
          cancelText: "Keep reviewing",
          destructive: true,
        });
        if (!discard || this.settled) return;
      } finally {
        this.confirmingDiscard = false;
      }
    }
    this.finish(false);
  }

  close(): void {
    // The close button reaches here too; finish() settles first, so its own close passes.
    if (!this.settled && this.decisionState() !== this.openedWith) { void this.requestCancel(); return; }
    super.close();
  }

  onOpen(): void {
    super.onOpen();
    const { contentEl, modalEl } = this;
    contentEl.empty();
    contentEl.addClass("molbio-smsa-verification-review-modal");
    modalEl.addClass("molbio-smsa-verification-review-frame");

    contentEl.createEl("p", {
      cls: "molbio-smsa-verification-review-explanation",
      text: this.model.explanation,
    });

    const warningSection = contentEl.createEl("section", {
      cls: "molbio-smsa-verification-review-section",
      attr: { "aria-labelledby": `${this.uid}-warning-heading` },
    });
    const warningHead = warningSection.createDiv({
      cls: "molbio-smsa-verification-review-section-head",
    });
    warningHead.createEl("h3", {
      cls: "molbio-smsa-verification-review-heading",
      text: "Findings",
      attr: { id: `${this.uid}-warning-heading` },
    });
    const countEl = warningHead.createSpan({ cls: "molbio-smsa-verification-review-count" });
    const warningList = warningSection.createEl("ul", {
      cls: "molbio-smsa-verification-review-list",
    });
    const explanationEl = contentEl.querySelector<HTMLElement>(".molbio-smsa-verification-review-explanation");
    const verdictEl = warningSection.createEl("p", {
      cls: "molbio-smsa-verification-review-verdict",
      attr: { "aria-live": "polite" },
    });
    let metricsEl: HTMLElement | null = null;
    let summaryEl: HTMLElement | null = null;
    // A span adds its coverage figure; the whole reference has none of its own.
    const renderMetrics = (): void => {
      if (!metricsEl) return;
      metricsEl.empty();
      for (const metric of this.model.metrics) {
        const metricEl = metricsEl.createDiv({ cls: "molbio-smsa-verification-review-metric" });
        metricEl.createEl("dt", { cls: "molbio-smsa-verification-review-metric-label", text: metric.label });
        metricEl.createEl("dd", { cls: "molbio-smsa-verification-review-metric-value", text: metric.value });
      }
    };
    const renderFindings = (): void => {
      renderMetrics();
      summaryEl?.setText(this.model.scopeSummary);
      const clean = this.model.warnings.length === 0;
      if (this.confirmBtn) this.confirmBtn.disabled = !this.spanValid || !this.gate.allowed;
      warningHead.hidden = clean;
      warningList.hidden = clean;
      warningSection.classList.toggle("is-clear", clean);
      const verified = this.gate.status === "verified" && clean && this.spanValid;
      this.confirmBtn?.classList.toggle("mod-cta", verified);
      this.confirmBtn?.classList.toggle("mod-warning", !verified);
      explanationEl?.setText(this.model.explanation);
      verdictEl.setText(this.spanValid ? this.model.verdict : "Verdict: choose a valid span");
      countEl.setText(String(this.model.warnings.length));
      countEl.setAttribute("aria-label", `${this.model.warnings.length} finding${this.model.warnings.length === 1 ? "" : "s"}`);
      warningList.empty();
      for (const warning of this.model.warnings) {
        const item = warningList.createEl("li", {
          cls: "molbio-smsa-verification-review-item",
        });
        item.createSpan({
          cls: "molbio-smsa-verification-review-marker",
          text: "!",
          attr: { "aria-hidden": "true" },
        });
        item.createSpan({
          cls: "molbio-smsa-verification-review-reason",
          text: warning,
        });
      }
    };


    const scopeSection = contentEl.createEl("section", {
      cls: "molbio-smsa-verification-review-section molbio-smsa-verification-review-scope",
      attr: { "aria-labelledby": `${this.uid}-scope-heading` },
    });
    scopeSection.createEl("h3", {
      cls: "molbio-smsa-verification-review-heading",
      text: "Review scope",
      attr: { id: `${this.uid}-scope-heading` },
    });
    const decisionsHost = contentEl.createDiv();
    const renderScope = (): void => {
      renderFindings();
      decisionsHost.empty();
      if (this.sites.length && this.spanValid) this.renderDecisions(decisionsHost, renderFindings);
    };
    this.renderSpanChoice(scopeSection, renderScope);
    if (!this.reassess) renderScope();
    metricsEl = scopeSection.createEl("dl", {
      cls: "molbio-smsa-verification-review-metrics",
    });
    renderMetrics();
    summaryEl = scopeSection.createEl("p", {
      cls: "molbio-smsa-verification-review-scope-summary",
      text: this.model.scopeSummary,
    });

    this.footerEl = contentEl.createDiv({
      cls: "molbio-smsa-verification-review-footer",
    });
    const actions = this.footerEl.createDiv({
      cls: "molbio-smsa-verification-review-actions",
    });
    const cancelBtn = actions.createEl("button", {
      cls: "molbio-smsa-verification-review-cancel",
      text: "Cancel",
      attr: { type: "button" },
    });
    cancelBtn.addEventListener("click", () => { void this.requestCancel(); });
    const confirmBtn = actions.createEl("button", {
      cls: "molbio-smsa-verification-review-confirm mod-warning",
      text: SANGER_VERIFICATION_CONFIRM_TEXT,
      attr: {
        type: "button",
        "aria-label": SANGER_VERIFICATION_CONFIRM_TEXT,
      },
    });
    this.confirmBtn = confirmBtn;
    renderFindings();
    confirmBtn.disabled = !this.spanValid || !this.gate.allowed;
    confirmBtn.addEventListener("click", () => {
      if (!this.spanValid || !this.gate.allowed) return;
      this.onDecisions?.([...this.decisions.values()], this.span, this.feature);
      this.finish(true);
    });

    this.dockFooterToFrame(this.footerEl);
    modalEl.addEventListener("keydown", this.handleKeydown);

    const view = contentEl.ownerDocument.defaultView;
    const focusScope = (): void => {
      if (cancelBtn.isConnected) (scopeSection.querySelector<HTMLElement>("select, input") ?? cancelBtn).focus({ preventScroll: true });
    };
    if (typeof view?.requestAnimationFrame === "function") {
      view.requestAnimationFrame(focusScope);
    } else {
      focusScope();
    }
  }

  onClose(): void {
    this.modalEl.removeEventListener("keydown", this.handleKeydown);
    this.footerEl?.remove();
    this.footerEl = null;
    this.contentEl.empty();
    this.settle(false);
    super.onClose();
  }

  private update(refresh: () => void): void {
    if (!this.reassess) return;
    this.gate = this.reassess([...this.decisions.values()], this.span, this.feature);
    this.model = buildSangerVerificationReviewModel(this.gate);
    refresh();
  }

  /** Whole reference, an annotated feature, or inclusive reference coordinates. */
  private renderSpanChoice(section: HTMLElement, refresh: () => void): void {
    if (!this.reassess) return;
    const choices = this.spanChoices.length ? [...this.spanChoices] : [{ label: "Whole reference", span: null }];
    // Keep a named selection even when it spans the entire reference or falls beyond the menu limit.
    if (this.feature && !choices.some(choice => reviewedFeatureKey(choice.feature) === reviewedFeatureKey(this.feature!))) {
      choices.push({ label: this.feature.name + " (" + this.feature.start + "–" + this.feature.end + ")",
        span: this.span, feature: this.feature });
    }
    const key = (span: SangerReviewedSpan | null): string => span ? `${span.start}..${span.end}` : "";
    const row = section.createDiv({ cls: "molbio-smsa-verification-review-span" });
    row.createEl("label", {
      text: "Reviewed span",
      attr: { for: `${this.uid}-span-select` },
    });
    const select = row.createEl("select", {
      cls: "dropdown", attr: { id: `${this.uid}-span-select` },
    });
    const values = choices.map((choice, index) => {
      const value = choices.findIndex(other => key(other.span) === key(choice.span)) === index
        ? key(choice.span) : key(choice.span) + "#" + index;
      select.createEl("option", { text: choice.label, attr: { value } });
      return value;
    });
    select.createEl("option", { text: "Custom span", attr: { value: "custom" } });
    const initial = choices.findIndex(choice => key(choice.span) === key(this.span)
      && reviewedFeatureKey(choice.feature) === reviewedFeatureKey(this.feature ?? undefined));
    select.value = values[initial] ?? "custom";
    const custom = section.createDiv();
    const customRow = custom.createDiv({ cls: "molbio-smsa-verification-review-span" });
    customRow.createEl("label", { text: "Reference bases (start..end)", attr: { for: `${this.uid}-span-input` } });
    const input = customRow.createEl("input", { attr: {
      id: `${this.uid}-span-input`, type: "text", placeholder: "start..end",
      "aria-describedby": `${this.uid}-span-error`,
    } });
    input.value = key(this.span);
    if (this.topology === "circular") custom.createEl("p", { text: "To cross the origin, enter a start greater than the end." });
    const error = custom.createEl("p", { attr: { id: `${this.uid}-span-error`, role: "alert" } });
    const change = (): void => {
      custom.hidden = select.value !== "custom";
      const choice = custom.hidden ? choices[values.indexOf(select.value)] : undefined;
      this.feature = choice?.feature ?? null;
      const span = custom.hidden ? choice?.span ?? null
        : parseSangerReviewedSpan(input.value, this.gate.templateLength, this.topology);
      this.spanValid = custom.hidden || span !== null;
      input.setAttribute("aria-invalid", String(!this.spanValid));
      error.setText(this.spanValid ? "" : `Enter start..end within reference bases 1–${this.gate.templateLength}.`);

      if (this.spanValid) { this.span = span; this.update(refresh); }
      else refresh();
    };
    select.addEventListener("change", change);
    input.addEventListener("input", change);
    change();
  }

  /** Accept or reject each difference; the verdict above updates as decisions change. */
  private renderDecisions(contentEl: HTMLElement, refresh: () => void): void {
    const sites: typeof this.sites = [], outside: typeof this.sites = [];
    for (const site of this.sites) (sangerDifferenceInSpan(site.key, this.span) ? sites : outside).push(site);
    const section = contentEl.createEl("section", {
      cls: "molbio-smsa-verification-review-section molbio-smsa-verification-review-differences",
      attr: { "aria-labelledby": `${this.uid}-differences-heading` },
    });
    section.createEl("h3", {
      cls: "molbio-smsa-verification-review-heading",
      text: "Differences",
      attr: { id: `${this.uid}-differences-heading` },
    });
    section.createEl("p", {
      cls: "molbio-smsa-verification-review-hint",
      text: "Accept intended changes. Read error needs at least as many measured Q20 reference calls across both flanks as variant calls. Reject keeps Differences found.",
    });
    const list = section.createEl("ul", { cls: "molbio-smsa-verification-review-decisions" });
    const update = (): void => this.update(refresh);
    const addSite = (list: HTMLElement, site: typeof sites[number]): void => {
      const label = describeSangerDifference(site.key);
      const item = list.createEl("li", { cls: "molbio-smsa-verification-review-decision" });
      item.createSpan({
        cls: "molbio-smsa-verification-review-decision-site",
        attr: { "data-difference-key": site.key },
        text: `${label} · ${site.reads} read${site.reads === 1 ? "" : "s"}${peakQualityText(site)}`,
      });
      for (const text of site.proteinImpacts ?? []) item.createSpan({ cls: "molbio-smsa-protein-impact", text });
      if (site.readErrorAllowed && site.readErrorTie) item.createEl("p", {
        cls: "molbio-smsa-verification-review-hint molbio-smsa-verification-review-tie",
        text: `${site.reads} read${site.reads === 1 ? "" : "s"} against ${site.reads}: check both traces.`,
      });
      const group = item.createDiv({
        cls: "molbio-smsa-verification-review-decision-actions",
        attr: { role: "group", "aria-label": `Decision for ${label}` },
      });
      const reason = item.createEl("input", {
        cls: "molbio-smsa-verification-review-decision-reason",
        attr: {
          type: "text",
          placeholder: "Reason (optional)",
          "aria-label": `Reason for ${label} (optional)`,
          maxlength: "500",
        },
      });
      reason.value = this.decisions.get(site.key)?.reason ?? "";
      // Read error only where the gate allows it (sangerReadErrorAllowed).
      const offered = site.readErrorAllowed ? (["accepted", "rejected", "read-error"] as const) : (["accepted", "rejected"] as const);
      const buttons = offered.map((decision) => {
        const button = group.createEl("button", {
          cls: `molbio-smsa-verification-review-${decision === "accepted" ? "accept" : decision === "rejected" ? "reject" : "read-error"}`,
          text: decision === "accepted" ? "Accept" : decision === "rejected" ? "Reject" : "Read error",
          attr: { type: "button", "aria-pressed": "false" },
        });
        button.addEventListener("click", () => {
          if (this.decisions.get(site.key)?.decision === decision) this.decisions.delete(site.key);
          else {
            this.decisions.set(site.key, {
              key: site.key, decision, by: "user", at: new Date().toISOString(),
              ...(reason.value.trim() ? { reason: reason.value.trim() } : {}),
            });
          }
          paint();
          update();
        });
        return { decision, button };
      });
      const paint = (): void => {
        reason.disabled = !this.decisions.has(site.key);
        reason.placeholder = reason.disabled ? "Choose a decision first" : "Reason (optional)";
        if (reason.disabled) reason.value = "";
        for (const { decision, button } of buttons) {
          button.setAttribute("aria-pressed", String(this.decisions.get(site.key)?.decision === decision));
        }
      };
      reason.addEventListener("input", () => {
        const current = this.decisions.get(site.key);
        if (!current) return;
        const text = reason.value.trim();
        if (text) current.reason = text;
        else delete current.reason;
      });
      paint();
    };
    for (const site of sites.slice(0, SANGER_REVIEW_MAX_DECISION_ROWS)) addSite(list, site);
    if (sites.length > SANGER_REVIEW_MAX_DECISION_ROWS) {
      const more = section.createEl("button", { text: `Show all (${sites.length})`, attr: { type: "button", "aria-expanded": "false" } });
      more.addEventListener("click", () => {
        const expand = more.getAttribute("aria-expanded") === "false";
        if (expand) for (const site of sites.slice(SANGER_REVIEW_MAX_DECISION_ROWS)) addSite(list, site);
        else while (list.children.length > SANGER_REVIEW_MAX_DECISION_ROWS) list.lastElementChild!.remove();
        more.setAttribute("aria-expanded", String(expand));
        more.textContent = expand ? "Show fewer" : `Show all (${sites.length})`;
      });
    }
    if (outside.length) {
      const disclosure = section.createEl("details");
      disclosure.createEl("summary", { text: `Outside the reviewed span (${outside.length})` });
      disclosure.addEventListener("toggle", () => {
        if (!disclosure.open || disclosure.querySelector("ul")) return;
        const others = disclosure.createEl("ul", { cls: "molbio-smsa-verification-review-decisions" });
        for (const site of outside) addSite(others, site);
      });
    }
  }

  private finish(confirmed: boolean): void {
    if (this.settled) return;
    this.settle(confirmed);
    this.close();
  }

  private settle(confirmed: boolean): void {
    if (this.settled) return;
    this.settled = true;
    this.onDecision(confirmed);
  }
}

/** " · Q34": the best quality behind a difference, when the evidence supplies it. */
function peakQualityText(site: object): string {
  const quality = (site as { peakQuality?: unknown }).peakQuality;
  return typeof quality === "number" && Number.isFinite(quality) && quality >= 0 ? ` · Q${Math.round(quality)}` : "";
}

export function reviewSangerVerificationEvidence(
  app: App,
  gate: SangerVerificationGate,
  opts: Pick<SangerVerificationReviewModalOptions, "reassess" | "onDecisions" | "spanChoices" | "differenceSites" | "topology"> = {},
): Promise<boolean> {
  return new Promise((resolve) => {
    new SangerVerificationReviewModal({
      app,
      gate,
      onDecision: resolve,
      ...opts,
    }).open();
  });
}
