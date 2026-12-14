import { App } from "obsidian";
import { MolBioModal } from "./molbio-modal";
import { inspectBoxMove, listBoxMoveJournals, parseBoxMoveJournal, recoverBoxMove } from "../inventory-box-move";
import { notify } from "../util/notify";

/** Report only: startup never chooses a direction for a physical box move. */
export async function reportPendingBoxMoves(app: App, showEmpty = false, onChanged?: () => void | Promise<void>): Promise<void> {
  const files = listBoxMoveJournals(app);
  if (files.length) new FreezerBoxRecoveryModal(app, onChanged).open();
  else if (showEmpty) notify.ok("No unfinished box moves.");
}

export class FreezerBoxRecoveryModal extends MolBioModal {
  constructor(app: App, private readonly onChanged?: () => void | Promise<void>) { super(app, { title: "Unfinished box moves", size: "md" }); }
  onOpen(): void {
    super.onOpen();
    this.contentEl.createEl("p", { text: "Review each item, then finish or undo the move." });
    void this.renderMoves();
  }
  private async renderMoves(): Promise<void> {
    const session = this.captureModalSession();
    const files = listBoxMoveJournals(this.app);
    for (const file of files) {
      const section = this.contentEl.createDiv();
      section.createEl("h3", { text: file.path });
      try {
        const source = await this.app.vault.read(file);
        const record = parseBoxMoveJournal(source, file.path);
        const states = await inspectBoxMove(this.app, record);
        if (!this.isModalSessionCurrent(session)) return;
        const list = section.createEl("ul");
        for (const target of record.targets) {
          const state = states.find((entry) => entry.path === target.path)!.state;
          const location = (value: typeof target.oldLocation) => [value.freezer, value.shelf, value.box, value.well].filter(Boolean).join(" / ");
          list.createEl("li", { text: `${target.path} — ${state === "old" ? "Original location" : state === "new" ? "Moved" : state === "changed" ? "Changed since move" : "Cannot read"}: ${location(target.oldLocation)} → ${location(target.newLocation)}` });
        }
        const error = section.createEl("p", { attr: { role: "alert" } });
        const buttons: HTMLButtonElement[] = [];
        for (const [direction, label] of [["finish", "Finish move"], ["undo", "Undo move"]] as const) {
          const button = section.createEl("button", { text: label, attr: { type: "button" } });
          buttons.push(button);
          button.disabled = states.some((entry) => entry.state === "changed" || entry.state === "unreadable")
            || !!record.resolution && record.resolution !== direction;
          button.addEventListener("click", () => {
            buttons.forEach((entry) => { entry.disabled = true; });
            void recoverBoxMove(this.app, file.path, source, direction).finally(() => this.onChanged?.()).then(() => {
              if (!this.isModalSessionCurrent(session)) return;
              section.empty();
              section.createEl("p", { text: direction === "finish" ? "Move finished." : "Move undone." });
            }, (failure) => {
              if (!this.isModalSessionCurrent(session)) return;
              error.setText(`${failure instanceof Error ? failure.message : String(failure)} Close and reopen Move recovery to refresh.`);
            });
          });
        }
      } catch (error) {
        if (!this.isModalSessionCurrent(session)) return;
        section.createEl("p", { text: `${error instanceof Error ? error.message : String(error)}`, attr: { role: "alert" } });
      }
    }
  }
}
