import { App, TFile } from "obsidian";
import type { Plasmid } from "../plasmid/types";
import {
  getWorkflowActionsForStage,
  renderWorkbenchActionButton,
  WORKFLOW_STAGE_ORDER,
  type ActionContext,
} from "./workbench-actions";
import { MolBioModal } from "./molbio-modal";

/**
 * The legacy `construct-workflow` command is retained for notebook and command
 * palette compatibility, but this surface is a catalog — not the guided
 * construct destination.  Keep the real "Build a construct" launcher out of
 * the catalog so choosing it can never reopen the same modal recursively.
 */
export function getWorkflowToolActionsForStage(stage: (typeof WORKFLOW_STAGE_ORDER)[number]) {
  return getWorkflowActionsForStage(stage).filter((action) => action.id !== "guided-workflow");
}

export interface ConstructWorkflowModalOptions {
  app: App;
  currentFile: TFile | null;
  currentPlasmid: Plasmid | null;
}

/**
 * A lifecycle tool catalog that routes users into the existing focused modals
 * and commands without hiding any underlying workflow.
 */
export class ConstructWorkflowModal extends MolBioModal {
  private readonly currentFile: TFile | null;
  private readonly currentPlasmid: Plasmid | null;
  private readonly actionCtx: ActionContext;

  constructor(opts: ConstructWorkflowModalOptions) {
    super(opts.app, { title: "Workflow tools" });
    this.currentFile = opts.currentFile;
    this.currentPlasmid = opts.currentPlasmid;
    this.actionCtx = {
      app: opts.app,
      currentFile: opts.currentFile,
      currentPlasmid: opts.currentPlasmid,
    };
  }

  onOpen(): void {
    super.onOpen();
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("molbio-construct-workflow-modal");

    const currentLabel = this.currentPlasmid
      ? `${this.currentPlasmid.name} · ${this.currentPlasmid.length.toLocaleString()} bp`
      : "No active plasmid note";
    contentEl.createEl("p", {
      cls: "molbio-modal-hint",
      text: `Browse tools by lifecycle stage. To build or edit a construct, use Build a construct from Home or the Workbench. Current context: ${currentLabel}.`,
    });

    // With no active plasmid, "Start" is the user's
    // logical entry stage — flag it as the current step so screen-reader users hear
    // "current step" when traversing the workflow. When a plasmid IS
    // present, no single stage is canonically "current" (any of Annotate /
    // Run / Visualize / Organize may apply), so we leave aria-current off
    // rather than guess and mislead.
    const currentStage = this.currentPlasmid ? null : "Start";

    // Defensive empty-state guard. If the action
    // vocabulary ever collapses to zero (mis-import, refactor regression),
    // surface that to the user instead of an empty modal with a stale
    // hint paragraph and nothing actionable.
    let anyAction = false;
    for (const stage of WORKFLOW_STAGE_ORDER) {
      const stageActions = getWorkflowToolActionsForStage(stage);
      if (stageActions.length > 0) {
        anyAction = true;
        break;
      }
    }
    if (!anyAction) {
      const empty = contentEl.createDiv({ cls: "molbio-modal-empty-state" });
      empty.createEl("h3", {
        text: "No workflow actions available",
        cls: "molbio-modal-empty-state-title",
      });
      empty.createEl("p", {
        text:
          "The workbench action vocabulary did not return any stages. "
          + "This is unexpected — try reloading Obsidian or opening the command palette directly.",
        cls: "molbio-modal-empty-state-desc",
      });
      return;
    }

    for (const stage of WORKFLOW_STAGE_ORDER) {
      // Each stage block becomes a labelled region so
      // assistive-tech users hear "Annotate, region" when they tab in, and the cards
      // inside are exposed as a semantic list so a screen reader's "X of N" count
      // reflects what the user sees.
      const section = contentEl.createDiv({
        cls: "molbio-construct-workflow-section",
        attr: { role: "group" },
      });
      const heading = section.createEl("h4", { text: stage });
      const headingId = `molbio-construct-workflow-stage-${stage.replace(/[^a-z0-9]+/gi, "-").toLowerCase()}`;
      heading.id = headingId;
      section.setAttribute("aria-labelledby", headingId);
      if (stage === currentStage) {
        section.setAttribute("aria-current", "step");
      }
      const stageActions = getWorkflowToolActionsForStage(stage);
      const grid = section.createDiv({
        cls: "molbio-construct-workflow-grid",
        attr: { role: "list", "aria-label": `${stage} actions` },
      });
      if (stageActions.length === 0) {
        // A stage with zero actions stays visible but
        // surfaces a placeholder line so the layout reads as "this stage
        // has no actions right now" rather than a confusing blank gap.
        grid.createEl("p", {
          cls: "molbio-construct-workflow-empty",
          text: "No actions registered for this stage.",
          attr: { role: "listitem" },
        });
        continue;
      }
      for (const action of stageActions) {
        // A hidden action draws no button, so it gets no card: an empty card
        // left a blank slot in the grid and an empty item in the list.
        if (action.availability?.(this.actionCtx)?.visible === false) continue;
        const card = grid.createDiv({
          cls: "molbio-construct-workflow-card",
          attr: { role: "listitem" },
        });
        renderWorkbenchActionButton(card, action, this.actionCtx, {
          showDescription: true,
          extraClass: "molbio-construct-workflow-card-btn",
        }).addEventListener("click", () => {
          const availability = action.availability?.(this.actionCtx);
          if (availability?.enabled === false) return;
          this.close();
        });
      }
    }
  }
}
