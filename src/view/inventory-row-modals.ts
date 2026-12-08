/**
 * inventory-row-modals.ts — per-row sub-modals for the inventory
 * browser: "Use / Consume" (collects an amount draw and routes it through the
 * engine transaction builder) and "Lot history" (lists an item's recorded
 * transactions). Both are thin presentational shells — the actual vault writes
 * and the vault scan live on the parent `InventoryModal`, passed in via the
 * `onConsume` callback / the pre-aggregated `records` array. This keeps the
 * Obsidian-IO surface in one place and these modals free of write logic.
 */
import { App, setIcon } from "obsidian";
import { MolBioModal } from "./molbio-modal";
import { createActionButton } from "./ui-utils";
import {
  inventoryAmountLabel,
  inventoryAmountUnitError,
  parseInventoryAmount,
  summarizeInventoryTransactions,
  type InventoryItem,
  type InventoryTransactionKind,
} from "../notebook-inventory";
import type { ConsumeInput, DisposeInput, ParsedInventoryTransaction } from "./inventory-ui-helpers";

// ────────────────────────────────────────────────────────────────────────────
// Consume sub-modal
// ────────────────────────────────────────────────────────────────────────────

export class InventoryConsumeModal extends MolBioModal {
  private readonly app2: App;
  private readonly item: InventoryItem;
  private readonly onConsume: (input: ConsumeInput) => Promise<void>;

  private amountInput!: HTMLInputElement;
  private outputInput!: HTMLInputElement;
  private protocolInput!: HTMLInputElement;
  private actorInput!: HTMLInputElement;
  private errorEl: HTMLElement | null = null;
  private submitting = false;

  constructor(
    app: App,
    item: InventoryItem,
    onConsume: (input: ConsumeInput) => Promise<void>,
    private readonly restoreRowFocus?: () => void,
  ) {
    super(app, { title: `Use ${item.name || item.id}` });
    this.app2 = app;
    this.item = item;
    this.onConsume = onConsume;
  }

  onOpen(): void {
    super.onOpen();
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("molbio-inventory-consume-modal");

    const wrap = contentEl.createDiv({ cls: "molbio-inventory-consume-wrap" });

    // Context line — show what's on hand so the draw is grounded.
    const ctx = wrap.createDiv({ cls: "molbio-inventory-consume-context" });
    ctx.createSpan({ cls: "molbio-inventory-consume-context-id", text: this.item.id });
    ctx.createSpan({
      cls: "molbio-inventory-consume-context-amount",
      text: this.item.amount ? `On hand: ${inventoryAmountLabel(this.item.amount)}` : "On hand: (amount unset)",
    });

    const form = wrap.createEl("form", { cls: "molbio-inventory-consume-form" });

    // Amount to draw (required). A bare number is refused ("Enter the amount in ml."), so the example
    // takes the stock's own unit; uL stays only when the stock has no unit the engine recognises.
    const stockUnit = this.item.amount && !inventoryAmountUnitError(this.item.amount)
      ? parseInventoryAmount(this.item.amount)?.unit
      : undefined;
    const amountField = this.field(form, "Amount to use", {
      required: true,
    });
    this.amountInput = amountField.createEl("input", {
      type: "text",
      cls: "molbio-inventory-form-input",
      attr: { placeholder: `e.g. 10 ${stockUnit || "uL"}`, autocomplete: "off", required: "true" },
    }) as HTMLInputElement;
    this.amountInput.addEventListener("input", () => this.clearError());

    const more = form.createEl("details", {
      cls: "molbio-inventory-form-section molbio-inventory-form-section--collapsible",
    });
    const summary = more.createEl("summary", {
      cls: "molbio-inventory-form-section-head molbio-inventory-form-section-summary",
    });
    const chevron = summary.createSpan({ cls: "molbio-inventory-form-section-chevron", attr: { "aria-hidden": "true" } });
    setIcon(chevron, "chevron-right");
    summary.createSpan({ text: "More" });
    const optionalFields = more.createDiv({ cls: "molbio-inventory-form-section-grid" });

    // Output item id (optional → aliquot).
    const outField = this.field(optionalFields, "Output item id", {
      hint: "Id of an aliquot this draw produces (records an aliquot).",
    });
    this.outputInput = outField.createEl("input", {
      type: "text",
      cls: "molbio-inventory-form-input",
      attr: { placeholder: "e.g. TUBE-20260524-0007", autocomplete: "off" },
    }) as HTMLInputElement;

    // Protocol run (optional).
    const protoField = this.field(optionalFields, "Protocol run", {
      hint: "Link this draw to a protocol-run note for traceability.",
    });
    this.protocolInput = protoField.createEl("input", {
      type: "text",
      cls: "molbio-inventory-form-input",
      attr: { placeholder: "e.g. Runs/2026-05-24-miniprep", autocomplete: "off" },
    }) as HTMLInputElement;

    // Actor (optional).
    const actorField = this.field(optionalFields, "Actor", {
      hint: "Who performed the draw (shows up in lot history).",
    });
    this.actorInput = actorField.createEl("input", {
      type: "text",
      cls: "molbio-inventory-form-input",
      attr: { placeholder: "e.g. initials / name", autocomplete: "off" },
    }) as HTMLInputElement;

    this.errorEl = form.createEl("span", {
      cls: "molbio-inventory-form-error is-hidden",
      attr: { "aria-live": "assertive", role: "alert" },
    });

    const actions = form.createDiv({ cls: "molbio-inventory-form-actions" });
    const cancel = actions.createEl("button", {
      text: "Cancel",
      cls: "molbio-inventory-form-cancel",
      attr: { type: "button" },
    });
    cancel.addEventListener("click", () => this.close());
    const submit = createActionButton(actions, {
      text: "Record use",
      cta: true,
      cls: "molbio-inventory-consume-submit",
      onClick: () => {},
    });
    submit.type = "submit";

    form.addEventListener("submit", (ev) => {
      ev.preventDefault();
      void this.submit();
    });

    queueMicrotask(() => this.amountInput.focus({ preventScroll: true }));
  }

  onClose(): void {
    super.onClose();
    queueMicrotask(() => this.restoreRowFocus?.());
  }

  private field(
    parent: HTMLElement,
    label: string,
    opts: { required?: boolean; hint?: string } = {},
  ): HTMLDivElement {
    const wrap = parent.createDiv({ cls: "molbio-inventory-consume-field" });
    const labelEl = wrap.createEl("label", { cls: "molbio-inventory-form-label", text: label });
    if (opts.required) {
      labelEl.createSpan({ text: " *", cls: "molbio-inventory-form-required", attr: { "aria-hidden": "true" } });
    }
    if (opts.hint) {
      wrap.createEl("span", { cls: "molbio-inventory-form-hint", text: opts.hint });
    }
    return wrap;
  }

  private clearError(): void {
    if (this.errorEl) {
      this.errorEl.empty();
      this.errorEl.addClass("is-hidden");
    }
    this.amountInput.removeAttribute("aria-invalid");
  }

  private showError(msg: string): void {
    if (this.errorEl) {
      this.errorEl.setText(msg);
      this.errorEl.removeClass("is-hidden");
    }
  }

  private async submit(): Promise<void> {
    if (this.submitting) return;
    const amountDelta = this.amountInput.value.trim();
    if (!amountDelta) {
      this.amountInput.setAttribute("aria-invalid", "true");
      this.amountInput.focus({ preventScroll: true });
      this.showError("Enter an amount to use.");
      return;
    }
    this.submitting = true;
    try {
      await this.onConsume({
        amountDelta,
        outputItemId: this.outputInput.value.trim() || undefined,
        protocolRun: this.protocolInput.value.trim() || undefined,
        actor: this.actorInput.value.trim() || undefined,
      });
      this.close();
    } catch (err) {
      this.submitting = false;
      this.amountInput.setAttribute("aria-invalid", "true");
      this.amountInput.focus({ preventScroll: true });
      this.showError(
        `Could not record use: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Lot-history sub-modal
// ────────────────────────────────────────────────────────────────────────────

export class InventoryDisposeModal extends MolBioModal {
  constructor(
    app: App,
    private readonly item: InventoryItem,
    private readonly onDispose: (input: DisposeInput) => Promise<void>,
  ) {
    super(app, { title: `Dispose — ${item.name || item.id}` });
  }

  onOpen(): void {
    super.onOpen();
    this.contentEl.empty();
    this.contentEl.createEl("p", {
      text: `Dispose all remaining material (${this.item.amount ?? "amount unrecorded"}) and archive this item.`,
    });
    const form = this.contentEl.createEl("form", { cls: "molbio-inventory-consume-form" });
    const reasonLabel = form.createEl("label", { text: "Reason" });
    const reason = reasonLabel.createEl("input", { attr: { type: "text", required: "true" } }) as HTMLInputElement;
    const actorLabel = form.createEl("label", { text: "Actor" });
    const actor = actorLabel.createEl("input", { attr: { type: "text", placeholder: "Name or initials" } }) as HTMLInputElement;
    const error = form.createEl("p", { cls: "molbio-inventory-form-error is-hidden", attr: { role: "alert" } });
    const actions = form.createDiv({ cls: "molbio-inventory-form-actions" });
    const cancel = actions.createEl("button", { text: "Cancel", attr: { type: "button" } });
    cancel.addEventListener("click", () => this.close());
    const submit = actions.createEl("button", { text: "Dispose material", cls: "mod-cta", attr: { type: "submit" } }) as HTMLButtonElement;
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      if (submit.disabled) return;
      submit.disabled = true;
      void this.onDispose({ reason: reason.value, actor: actor.value }).then(
        () => this.close(),
        (failure) => {
          submit.disabled = false;
          error.setText(failure instanceof Error ? failure.message : String(failure));
          error.removeClass("is-hidden");
        },
      );
    });
    queueMicrotask(() => reason.focus());
  }
}

const KIND_LABELS: Record<InventoryTransactionKind, string> = {
  created: "Created",
  restocked: "Restocked",
  adjusted: "Adjusted",
  reconciled: "Reconciled",
  merged: "Merged",
  "freeze-cycle": "Freeze cycle",
  transferred: "Transferred",
  moved: "Moved",
  reserved: "Reserved",
  released: "Released",
  aliquoted: "Aliquoted",
  used: "Used",
  depleted: "Depleted",
  disposed: "Disposed",
  thawed: "Thawed",
  "status-change": "Status change",
  note: "Note",
};

export class InventoryHistoryModal extends MolBioModal {
  private readonly item: InventoryItem;
  private readonly records: ReadonlyArray<ParsedInventoryTransaction>;

  constructor(
    app: App,
    item: InventoryItem,
    records: ReadonlyArray<ParsedInventoryTransaction>,
  ) {
    super(app, { title: `Lot history — ${item.name || item.id}` });
    this.item = item;
    this.records = records;
  }

  onOpen(): void {
    super.onOpen();
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("molbio-inventory-history-modal");
    const wrap = contentEl.createDiv({ cls: "molbio-inventory-history-wrap" });

    if (this.records.length === 0) {
      const empty = wrap.createDiv({ cls: "molbio-inventory-history-empty" });
      const icon = empty.createSpan({ cls: "molbio-inventory-history-empty-icon", attr: { "aria-hidden": "true" } });
      setIcon(icon, "history");
      empty.createEl("p", {
        cls: "molbio-inventory-history-empty-title",
        text: "No recorded transactions yet",
      });
      empty.createEl("p", {
        cls: "molbio-inventory-history-empty-sub",
        text: `Use the "Use / consume" action on ${this.item.name || this.item.id} to start its lot history.`,
      });
      return;
    }

    // Summary line — counts by kind via the engine aggregator.
    // `summarizeInventoryTransactions` only reads each record's `kind`, so the
    // parsed history records satisfy it without a full InventoryTransaction.
    const counts = summarizeInventoryTransactions(
      this.records as unknown as Parameters<typeof summarizeInventoryTransactions>[0],
    );
    const summary = wrap.createDiv({
      cls: "molbio-inventory-history-summary",
      attr: { role: "status" },
    });
    const summaryParts = (Object.entries(counts) as Array<[InventoryTransactionKind, number]>)
      .filter(([, n]) => n > 0)
      .map(([kind, n]) => `${n} ${KIND_LABELS[kind] ?? kind}`);
    summary.setText(
      `${this.records.length} transaction${this.records.length === 1 ? "" : "s"}`
        + (summaryParts.length ? ` · ${summaryParts.join(", ")}` : ""),
    );

    const list = wrap.createDiv({ cls: "molbio-inventory-history-list" });
    for (const rec of this.records) {
      this.renderRow(list, rec);
    }
  }

  private renderRow(parent: HTMLElement, rec: ParsedInventoryTransaction): void {
    const row = parent.createDiv({ cls: "molbio-inventory-history-row" });

    const head = row.createDiv({ cls: "molbio-inventory-history-row-head" });
    const kindLabel = rec.kind ? (KIND_LABELS[rec.kind] ?? rec.kind) : "Transaction";
    const used = rec.kind === "used" && rec.amountDelta && rec.beforeAmount && rec.afterAmount;
    const before = used ? rec.beforeAmount!.replace(/\s+([^\s]+)$/, (suffix) => rec.afterAmount!.endsWith(suffix) ? "" : suffix) : "";
    head.createSpan({
      cls: `molbio-inventory-history-kind molbio-inventory-history-kind--${rec.kind ?? "note"}`,
      text: used ? `Used ${rec.amountDelta} (${before} → ${rec.afterAmount})` : kindLabel,
    });
    head.createSpan({
      cls: "molbio-inventory-history-time",
      text: formatTimestamp(rec.timestamp),
    });

    const detail = row.createDiv({ cls: "molbio-inventory-history-detail" });

    // before → after amount (the headline of a consume).
    if (!used && (rec.beforeAmount !== undefined || rec.afterAmount !== undefined)) {
      const amt = detail.createSpan({ cls: "molbio-inventory-history-amount" });
      amt.createSpan({ cls: "molbio-inventory-history-amount-before", text: rec.beforeAmount ?? "—" });
      const arrow = amt.createSpan({ cls: "molbio-inventory-history-arrow", attr: { "aria-hidden": "true" } });
      setIcon(arrow, "arrow-right");
      amt.createSpan({ cls: "molbio-inventory-history-amount-after", text: rec.afterAmount ?? "—" });
    } else if (!used && rec.amountDelta) {
      detail.createSpan({ cls: "molbio-inventory-history-amount", text: `Δ ${rec.amountDelta}` });
    }

    if (rec.beforeStatus && rec.afterStatus && rec.beforeStatus !== rec.afterStatus) {
      detail.createSpan({
        cls: "molbio-inventory-history-status",
        text: `${rec.beforeStatus} → ${rec.afterStatus}`,
      });
    }
    if (rec.fromLocation || rec.toLocation) {
      detail.createSpan({
        cls: "molbio-inventory-history-location",
        text: `${rec.fromLocation ?? "—"} → ${rec.toLocation ?? "—"}`,
      });
    }

    const meta: string[] = [];
    if (rec.actor) meta.push(rec.actor);
    if (rec.protocolRun) meta.push(rec.protocolRun);
    if (meta.length) {
      row.createDiv({ cls: "molbio-inventory-history-meta", text: meta.join(" · ") });
    }
  }
}

function formatTimestamp(ts: string | undefined): string {
  if (!ts) return "(no timestamp)";
  const parsed = Date.parse(ts);
  if (!Number.isFinite(parsed)) return ts;
  const d = new Date(parsed);
  // Local, compact: 2026-05-24 14:32
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
