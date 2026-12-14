/**
 * cloning-canvas-modal.ts — retired "Create cloning strategy canvas" form.
 *
 * The command id `create-cloning-canvas` stays so saved hotkeys keep working;
 * it now opens the Strategy canvas flow (`emit-strategy-canvas`), which lays
 * out the same strategy with a live preview. The Strategy canvas loads on
 * demand: this file must never import it statically.
 */

import type { App } from "obsidian";
import { notify } from "../util/notify";

export class CloningCanvasModal {
  constructor(private readonly app: App) {}

  open(): void {
    import("./strategy-canvas-modal").then(
      (mod) => mod.openStrategyCanvasFlow(this.app),
      (err) => notify.error("Open strategy canvas", err),
    );
  }
}
