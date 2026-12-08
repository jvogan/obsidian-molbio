/**
 * Mol* is unavailable until its runtime can be shipped as reviewed, bundled
 * plugin code. Keep these types for older structure-view state handlers, but
 * never load a script from the vault or a remote host.
 */

import type { App } from "obsidian";

export class MolstarLoadError extends Error {
  constructor(message = "Mol* is not available. Use the bundled 3Dmol viewer.") {
    super(message);
    this.name = "MolstarLoadError";
  }
}

export interface MolstarRuntime {
  Viewer: unknown;
}

export class MolstarViewerInstance {
  dispose(): void {}
  exportSnapshot(): string { throw new MolstarLoadError(); }
  async loadSnapshot(_text: string): Promise<void> { throw new MolstarLoadError(); }
  resize(): void {}
}

export async function loadMolstar(_app: App): Promise<MolstarRuntime> {
  throw new MolstarLoadError();
}

export async function createMolstarViewer(
  _container: HTMLElement,
  _runtime: MolstarRuntime,
  _pdbText: string,
  _options?: { colorByPlddt?: boolean; backgroundColor?: string },
): Promise<MolstarViewerInstance> {
  throw new MolstarLoadError();
}
