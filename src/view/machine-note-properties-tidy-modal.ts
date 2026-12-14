import { App, Setting } from "obsidian";
import {
  applyMachineNotePropertyTidy,
  previewMachineNotePropertyTidy,
  type MachinePropertyTidyIssue,
  type MachinePropertyTidyPlan,
  type MachinePropertyTidyResult,
} from "../cloning-note-metadata";
import { groupPlasmidMetadataSyncChanges } from "./dataview-sync";
import { MolBioModal } from "./molbio-modal";
import { notify } from "../util/notify";

const EXAMPLE_LIMIT = 3;
const PREVIEW_LIMIT = 2400;

export class MachineNotePropertyTidyModal extends MolBioModal {
  private active = false;
  private plan: MachinePropertyTidyPlan | null = null;
  private applyController: AbortController | null = null;

  constructor(app: App) {
    super(app, {
      title: "Tidy generated properties",
      description: "Review the properties MolBio generated before moving eligible values into hidden note metadata.",
      size: "lg",
    });
  }

  onOpen(): void {
    super.onOpen();
    this.active = true;
    this.renderLoading();
    void this.loadPreview();
  }

  onClose(): void {
    this.active = false;
    this.applyController?.abort();
    super.onClose();
  }

  private renderLoading(): void {
    this.contentEl.empty();
    this.contentEl.createEl("p", { text: "Reading note Properties…", attr: { role: "status", "aria-live": "polite" } });
  }

  private async loadPreview(): Promise<void> {
    try {
      const plan = await previewMachineNotePropertyTidy(this.app, {
        onProgress: (progress) => {
          if (!this.active || progress.phase !== "preview") return;
          const status = this.contentEl.querySelector<HTMLElement>("[role=status]");
          if (status) status.textContent = `Reading note Properties: ${progress.completed.toLocaleString()} of ${progress.total.toLocaleString()}${progress.path ? ` — ${progress.path}` : ""}`;
        },
      });
      if (!this.active) return;
      this.plan = plan;
      this.renderPreview(plan);
    } catch (error) {
      if (!this.active) return;
      this.contentEl.empty();
      this.contentEl.createEl("p", { text: `Preview failed: ${error instanceof Error ? error.message : String(error)}`, cls: "mod-warning" });
      new Setting(this.contentEl).addButton((button) => button.setButtonText("Close").onClick(() => this.close()));
    }
  }

  private renderPreview(plan: MachinePropertyTidyPlan): void {
    this.contentEl.empty();
    const summary = plan.candidates.length === 0
      ? "No MolBio properties need tidying."
      : `${plan.movedProperties.toLocaleString()} ${plan.movedProperties === 1 ? "property" : "properties"} in ${plan.candidates.length.toLocaleString()} ${plan.candidates.length === 1 ? "note" : "notes"} will move into hidden MolBio metadata.`;
    this.contentEl.createEl("p", { text: summary });
    this.contentEl.createEl("p", {
      text: "Other Properties stay visible. Values changed since MolBio wrote them stay in place. So do values with inline YAML comments.",
    });
    this.contentEl.createEl("p", { text: `Scanned ${plan.scannedNotes.toLocaleString()} Markdown notes.` });
    this.renderCandidateGroups(plan);
    this.renderExamples(plan);
    this.renderIssues("Properties staying in place", plan.skipped);
    this.renderIssues("Preview failures", plan.failed);
    const status = this.contentEl.createDiv({ attr: { role: "status", "aria-live": "polite" } });
    if (plan.candidates.length === 0) status.setText("No files will be written.");
    new Setting(this.contentEl)
      .addButton((button) => button.setButtonText("Cancel").onClick(() => this.close()))
      .addButton((button) => button.setButtonText("Apply tidy").setCta()
        .setDisabled(plan.candidates.length === 0)
        .onClick(() => void this.applyPlan(status)));
  }

  private renderCandidateGroups(plan: MachinePropertyTidyPlan): void {
    if (plan.candidates.length === 0) return;
    const rows: string[] = [];
    for (const candidate of plan.candidates) {
      for (const key of candidate.movedKeys) {
        rows.push(`${candidate.path} — ${key}: moved`);
      }
    }
    const section = this.contentEl.createEl("details");
    const groups = groupPlasmidMetadataSyncChanges(rows);
    section.createEl("summary", { text: `Properties grouped by name (${groups.length})` });
    const body = section.createDiv();
    for (const propertyGroup of groups) {
      const group = body.createEl("details");
      group.createEl("summary", { text: `Move ${propertyGroup.property} · ${propertyGroup.noteCount.toLocaleString()} notes` });
      let rendered = false;
      group.addEventListener("toggle", () => {
        if (!group.open || rendered) return;
        const list = group.createEl("ul");
        for (const row of propertyGroup.rows) {
          const separator = row.lastIndexOf(" — ");
          const path = separator >= 0 ? row.slice(0, separator) : "Note";
          list.createEl("li", { text: path });
        }
        rendered = true;
      });
    }
  }

  private renderExamples(plan: MachinePropertyTidyPlan): void {
    if (plan.candidates.length === 0) return;
    this.contentEl.createEl("h3", { text: "Example Properties changes" });
    for (const candidate of plan.candidates.slice(0, EXAMPLE_LIMIT)) {
      const details = this.contentEl.createEl("details");
      details.createEl("summary", { text: `${candidate.path} — ${candidate.movedKeys.join(", ")}` });
      details.createEl("h4", { text: "Before" });
      details.createEl("pre", { text: previewText(frontmatterText(candidate.beforeSource)) });
      details.createEl("h4", { text: "After" });
      details.createEl("pre", { text: previewText(frontmatterText(candidate.afterSource)) });
    }
  }

  private renderIssues(title: string, issues: readonly MachinePropertyTidyIssue[]): void {
    if (issues.length === 0) return;
    const byReason = new Map<string, MachinePropertyTidyIssue[]>();
    for (const issue of issues) {
      const grouped = byReason.get(issue.reason) ?? [];
      grouped.push(issue);
      byReason.set(issue.reason, grouped);
    }
    const section = this.contentEl.createEl("details");
    section.createEl("summary", {
      text: `${title} (${uniquePathCount(issues).toLocaleString()} notes · ${issues.length.toLocaleString()} entries)`,
    });
    for (const [reason, grouped] of byReason) {
      const detail = section.createEl("details");
      detail.createEl("summary", { text: `${reason} — ${grouped.length.toLocaleString()}` });
      const list = detail.createEl("ul");
      list.hidden = true;
      let rendered = false;
      detail.addEventListener("toggle", () => {
        if (!detail.open || rendered) return;
        for (const issue of grouped) {
          const item = document.createElement("li");
          item.textContent = issue.key ? `${issue.path} — ${issue.key}` : issue.path;
          list.append(item);
        }
        list.hidden = false;
        rendered = true;
      });
    }
  }

  private async applyPlan(status: HTMLElement): Promise<void> {
    const plan = this.plan;
    if (!plan || !this.active) return;
    const controller = new AbortController();
    this.applyController = controller;
    this.contentEl.querySelectorAll<HTMLButtonElement>("button").forEach((button) => button.disabled = true);
    try {
      const result = await applyMachineNotePropertyTidy(this.app, plan, {
        signal: controller.signal,
        onProgress: (progress) => {
          if (!this.active || progress.phase !== "apply") return;
          status.textContent = progress.total === 0
            ? "No files to apply."
            : `Tidying note ${progress.completed.toLocaleString()} of ${progress.total.toLocaleString()}${progress.path ? ` — ${progress.path}` : ""}`;
        },
      });
      if (!this.active) {
        if (result.cancelledAfter) {
          notify.warn(`Tidy cancelled after ${result.cancelledAfter.completed.toLocaleString()} of ${result.cancelledAfter.total.toLocaleString()} notes`);
        }
        return;
      }
      this.renderResult(result);
    } catch (error) {
      if (!this.active) return;
      status.textContent = `Tidy failed: ${error instanceof Error ? error.message : String(error)}`;
      this.contentEl.querySelectorAll<HTMLButtonElement>("button").forEach((button) => button.disabled = false);
    } finally {
      if (this.applyController === controller) this.applyController = null;
    }
  }

  private renderResult(result: MachinePropertyTidyResult): void {
    this.contentEl.empty();
    this.contentEl.createEl("p", {
      text: result.cancelledAfter
        ? `Tidy cancelled after ${result.cancelledAfter.completed.toLocaleString()} of ${result.cancelledAfter.total.toLocaleString()} notes. Moved ${result.movedProperties.toLocaleString()} properties in ${result.movedNotes.toLocaleString()} notes; skipped ${uniquePathCount(result.skipped).toLocaleString()} notes; failed ${uniquePathCount(result.failed).toLocaleString()}.`
        : `Moved ${result.movedProperties.toLocaleString()} properties in ${result.movedNotes.toLocaleString()} notes; skipped ${uniquePathCount(result.skipped).toLocaleString()} notes; failed ${uniquePathCount(result.failed).toLocaleString()}.`,
    });
    this.renderIssues("Moved notes", result.moved.map(({ path, keys }) => ({ path, reason: keys.join(", ") })));
    this.renderIssues("Skipped notes", result.skipped);
    this.renderIssues("Failed notes", result.failed);
    new Setting(this.contentEl).addButton((button) => button.setButtonText("Close").onClick(() => this.close()));
  }
}

function frontmatterText(source: string): string {
  const match = source.match(/^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/);
  return match?.[1] ?? "(No Properties)";
}

function previewText(source: string): string {
  return source.length > PREVIEW_LIMIT ? `${source.slice(0, PREVIEW_LIMIT)}\n… preview truncated` : source;
}

function uniquePathCount(issues: readonly MachinePropertyTidyIssue[]): number {
  return new Set(issues.map((issue) => issue.path)).size;
}

export async function openMachineNotePropertyTidy(app: App): Promise<void> {
  new MachineNotePropertyTidyModal(app).open();
}
