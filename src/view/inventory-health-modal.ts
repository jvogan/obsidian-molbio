/**
 * Inventory database Health (I25): one row per issue with the affected note
 * as a link, the detail, and a repair button. Repairs that write run behind a
 * confirmation that shows the exact change; after a repair, Health rescans
 * and re-renders in place. The Inventory controller owns the scan and the
 * writes (`InventoryHealthActions`); this module owns only the presentation.
 */
import { App, TFile } from "obsidian";
import type {
  InventoryHealthIssue,
  InventoryHealthReport,
  InventoryRepairDraft,
} from "../inventory-health";
import {
  inventoryOperationJournalPath,
  type InventoryOperationJournalRecord,
} from "../inventory-operation-journal";
import type { InventoryDriftReport } from "../plasmid-inventory-link";
import { notify } from "../util/notify";
import { MolBioModal } from "./molbio-modal";

/** Everything Health renders and repairs act on, from one scan. */
export interface InventoryHealthSnapshot {
  report: InventoryHealthReport;
  journals: InventoryOperationJournalRecord[];
  journalPathById: ReadonlyMap<string, string>;
  drift: InventoryDriftReport;
}

/** "repaired" refreshes Health in place, "opened" closes it (the user moved
 *  to a note or the edit form), and "cancelled" leaves it as it was. */
export type InventoryHealthRepairOutcome = "repaired" | "opened" | "cancelled";

export interface InventoryHealthActions {
  reload(): Promise<InventoryHealthSnapshot | null>;
  repair(issue: InventoryHealthIssue, snapshot: InventoryHealthSnapshot): Promise<InventoryHealthRepairOutcome>;
  repairAllProperties?(issues: readonly InventoryHealthIssue[]): Promise<InventoryHealthRepairOutcome>;
  restoreFocus?(): void;
  openPath(path: string): void;
}

const INVENTORY_HEALTH_GROUPS: ReadonlyArray<{ label: string; kinds: ReadonlyArray<InventoryHealthIssue["kind"]> }> = [
  { label: "Item IDs", kinds: ["identity"] },
  { label: "Stock details", kinds: ["stock-details"] },
  { label: "Unfinished operations", kinds: ["operation"] },
  { label: "Plasmid links", kinds: ["broken-link", "orphaned-stock", "stale-backlink", "missing-backlink"] },
  { label: "Files", kinds: ["malformed-date", "blocked-artifact", "legacy-properties"] },
];

/** The note an issue row links to. Operation journals may live in either
 *  journal folder, so prefer the path the scan actually found. */
export function inventoryHealthIssuePath(
  issue: InventoryHealthIssue,
  snapshot: Pick<InventoryHealthSnapshot, "journals" | "journalPathById">,
): string {
  if (issue.kind !== "operation") return issue.path;
  const journal = snapshot.journals.find(
    (record) => inventoryOperationJournalPath(record.operationId) === issue.path,
  );
  return (journal && snapshot.journalPathById.get(journal.operationId)) ?? issue.path;
}

/** The drift record behind a stale-backlink issue. The issue carries only
 *  the plasmid path and a detail line, so match both. */
export function inventoryHealthStaleStock(
  issue: InventoryHealthIssue,
  drift: Pick<InventoryDriftReport, "unmatchedFrontmatterStocks">,
): { plasmidPath: string; missingStockId: string } | null {
  if (issue.kind !== "stale-backlink") return null;
  return drift.unmatchedFrontmatterStocks.find((record) =>
    record.plasmidPath === issue.path && issue.detail === `Stock ${record.missingStockId} is missing`,
  ) ?? null;
}

/** Before/after view of a plasmid's `inventory-stocks` for a confirmation. */
export function renderInventoryStockListChange(
  parent: HTMLElement,
  path: string,
  before: readonly string[],
  after: readonly string[],
): void {
  const change = parent.createDiv({ cls: "molbio-inventory-health-change" });
  change.createEl("code", { text: path, cls: "molbio-inventory-health-change-path" });
  const list = change.createEl("dl");
  list.createEl("dt", { text: "inventory-stocks now" });
  list.createEl("dd", { text: before.length > 0 ? before.join(", ") : "(empty)" });
  list.createEl("dt", { text: "After the repair" });
  list.createEl("dd", { text: after.length > 0 ? after.join(", ") : "(empty)" });
}

/** Compact, actionable Inventory Database Health Center. */
export class InventoryHealthModal extends MolBioModal {
  private snapshot: InventoryHealthSnapshot;
  private repairing = false;

  constructor(
    app: App,
    snapshot: InventoryHealthSnapshot,
    private readonly actions: InventoryHealthActions,
  ) {
    super(app, {
      title: "Inventory database health",
      size: "md",
    });
    this.snapshot = snapshot;
  }

  onOpen(): void {
    super.onOpen();
    this.contentEl.addClass("molbio-inventory-health-modal");
    this.render();
  }

  onClose(): void {
    super.onClose();
    queueMicrotask(() => this.actions.restoreFocus?.());
  }

  private render(focusRepairAt?: number): void {
    const content = this.contentEl;
    content.empty();
    const { report } = this.snapshot;
    const summary = content.createDiv({ cls: "molbio-inventory-health-summary" });
    summary.createEl("strong", {
      text: report.summary.needsReview
        ? `${report.summary.issueCount} issue${report.summary.issueCount === 1 ? "" : "s"} need${report.summary.issueCount === 1 ? "s" : ""} review`
        : "Inventory health is clear",
    });

    if (report.summary.needsReview) summary.createEl("p", {
      text: "Review inventory issues. Repairs change nothing until you confirm them.",
    });

    const legacyIssues = report.issues.filter((issue) => issue.action === "repair-properties");
    if (legacyIssues.length > 0 && this.actions.repairAllProperties) {
      const all = content.createEl("button", {
        text: `Repair all properties (${legacyIssues.length})`,
        cls: "molbio-inventory-health-repair-all",
        attr: { type: "button" },
      });
      all.addEventListener("click", () => void this.runRepairAll(legacyIssues, all));
    }

    for (const group of INVENTORY_HEALTH_GROUPS) {
      const issues = report.issues.filter((issue) => group.kinds.includes(issue.kind));
      if (issues.length === 0) continue;
      const section = content.createDiv({ cls: "molbio-inventory-health-section" });
      section.createEl("h3", { text: `${group.label} (${issues.length})` });
      const list = section.createDiv({ cls: "molbio-inventory-health-issues", attr: { role: "list" } });
      for (const issue of issues) this.renderIssueRow(list, issue);
    }

    const close = content.createEl("button", { text: "Close", attr: { type: "button" } });
    close.addEventListener("click", () => this.close());

    if (focusRepairAt !== undefined) {
      const repairs = content.querySelectorAll<HTMLButtonElement>(".molbio-inventory-health-repair");
      (repairs[Math.min(focusRepairAt, repairs.length - 1)] ?? close).focus();
    }
  }

  private renderIssueRow(list: HTMLElement, issue: InventoryHealthIssue): void {
    const row = list.createDiv({
      cls: "molbio-inventory-health-row",
      attr: { role: "listitem", "data-issue-kind": issue.kind },
    });
    const rowSummary = row.createDiv({ cls: "molbio-inventory-health-row-summary" });
    this.renderPath(rowSummary, inventoryHealthIssuePath(issue, this.snapshot));
    rowSummary.createSpan({ text: issue.detail, cls: "molbio-inventory-health-detail" });
    if (issue.kind === "missing-backlink" && issue.affectedPath) {
      const stock = rowSummary.createSpan({ cls: "molbio-inventory-health-detail" });
      stock.appendText("Stock note: ");
      this.renderPath(stock, issue.affectedPath);
    }
    const repair = row.createEl("button", {
      text: issue.action === "recover-operation" ? "Review operation" : issue.actionLabel,
      cls: "molbio-inventory-health-repair",
      attr: { type: "button" },
    });
    repair.addEventListener("click", () => void this.runRepair(issue, repair));
    if (issue.kind === "identity") {
      const draft = this.snapshot.report.identity.repairDrafts.find((candidate) => candidate.sourcePath === issue.path);
      if (draft) this.renderRepairDraftPreview(row, draft);
    }
  }

  /** A path to an existing note is a link; a missing one stays plain text,
   *  because opening an unresolved link would create an empty note. */
  private renderPath(parent: HTMLElement, path: string): void {
    if (!(this.app.vault.getAbstractFileByPath(path) instanceof TFile)) {
      parent.createEl("code", { text: path, cls: "molbio-inventory-health-path" });
      return;
    }
    const link = parent.createEl("a", {
      text: path,
      cls: "internal-link molbio-inventory-health-path",
      href: path,
    });
    link.addEventListener("click", (event) => {
      event.preventDefault();
      this.actions.openPath(path);
      this.close();
    });
  }

  private async runRepair(issue: InventoryHealthIssue, button: HTMLButtonElement): Promise<void> {
    if (this.repairing) return;
    const session = this.captureModalSession();
    const rowIndex = this.snapshot.report.issues.indexOf(issue);
    this.repairing = true;
    button.disabled = true;
    button.setAttribute("aria-busy", "true");
    try {
      const outcome = await this.actions.repair(issue, this.snapshot);
      if (!this.isModalSessionCurrent(session)) return;
      if (outcome === "opened") {
        this.close();
        return;
      }
      if (outcome === "repaired") {
        const next = await this.actions.reload();
        if (!this.isModalSessionCurrent(session) || !next) return;
        this.snapshot = next;
        this.render(Math.max(0, rowIndex));
      }
    } catch (err) {
      if (this.isModalSessionCurrent(session)) notify.error("Inventory repair", err);
    } finally {
      this.repairing = false;
      if (button.isConnected) {
        button.disabled = false;
        button.removeAttribute("aria-busy");
      }
    }
  }

  private async runRepairAll(issues: readonly InventoryHealthIssue[], button: HTMLButtonElement): Promise<void> {
    if (this.repairing || !this.actions.repairAllProperties) return;
    const session = this.captureModalSession();
    this.repairing = true;
    button.disabled = true;
    button.setAttribute("aria-busy", "true");
    try {
      const outcome = await this.actions.repairAllProperties(issues);
      if (!this.isModalSessionCurrent(session) || outcome !== "repaired") return;
      const next = await this.actions.reload();
      if (!this.isModalSessionCurrent(session) || !next) return;
      this.snapshot = next;
      this.render();
      (this.contentEl.querySelector<HTMLElement>(".molbio-inventory-health-repair-all")
        ?? this.contentEl.querySelector<HTMLElement>(".mod-cta"))?.focus();
    } catch (error) {
      if (this.isModalSessionCurrent(session)) notify.error("Repair inventory properties", error);
    } finally {
      this.repairing = false;
      if (button.isConnected) {
        button.disabled = false;
        button.removeAttribute("aria-busy");
      }
    }
  }

  private renderRepairDraftPreview(parent: HTMLElement, draft: InventoryRepairDraft): void {
    const details = parent.createEl("details", { cls: "molbio-inventory-health-draft" });
    details.createEl("summary", { text: `Preview stable-ID draft (${draft.stableId})` });
    details.createEl("pre", { text: draft.markdown });
  }
}
