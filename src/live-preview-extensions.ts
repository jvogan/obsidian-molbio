import { forceParsing, syntaxTreeAvailable } from "@codemirror/language";
import type { Extension } from "@codemirror/state";
import { ViewPlugin } from "@codemirror/view";
import { editorInfoField, editorLivePreviewField, type Plugin, type TFile } from "obsidian";
import { blockEndPastView } from "./live-preview-blocks";
import { inventoryNoteLivePreview, type InventoryCardRenderer } from "./inventory-note-view";
import { drawPlasmidSetupCard, plasmidSetupLivePreview, setupCardOpener } from "./plasmid-note-setup-card";
import { projectEntriesLivePreview, type ProjectCardRenderer } from "./project-note-entries";
import { mountInventoryCard } from "./view/inventory-note-card";
import { mountProjectEntriesCard } from "./view/project-entries-card";

function parseVisibleBlocks() {
  // Live Preview stops parsing just past the viewport, so a long block (a
  // saved MSA report's) stays source until the parse reaches its end. One
  // bounded parse; a block it cannot finish completes on scroll.
  const MOLBIO_CODE_FENCE_RE = /^ {0,3}(?:`{3,}|~{3,})(?:molbio-|plasmid|sequence|sanger|msa)/m;
  return ViewPlugin.define((view) => {
    let parseTimer: number | null = null;
    const clearParseTimer = (): void => {
      if (parseTimer !== null) {
        window.clearTimeout(parseTimer);
        parseTimer = null;
      }
    };
    const check = () => {
      if (syntaxTreeAvailable(view.state)) {
        clearParseTimer();
        return;
      }
      const doc = view.state.doc;
      const from = doc.lineAt(Math.max(0, Math.min(doc.length, view.viewport.from - 2048))).from;
      const to = doc.lineAt(Math.max(0, Math.min(doc.length, view.viewport.to + 2048))).to;
      const hasNearbyMolbioFence = MOLBIO_CODE_FENCE_RE.test(doc.sliceString(from, to))
        || (from > 0 && MOLBIO_CODE_FENCE_RE.test(doc.sliceString(0, Math.min(from, 4096))));
      if (!hasNearbyMolbioFence) {
        clearParseTimer();
        return;
      }
      const end = syntaxTreeAvailable(view.state) ? 0 : blockEndPastView(view.state.doc.toString(), view.viewport.to);
      clearParseTimer();
      if (end) {
        parseTimer = window.setTimeout(() => {
          parseTimer = null;
          forceParsing(view, end, 500);
        }, 50);
      }
    };
    check();
    return {
      update: (update) => { if (update.viewportChanged || update.docChanged) check(); },
      destroy: clearParseTimer,
    };
  });
}

interface CardRenderers {
  inventory: InventoryCardRenderer;
  project: ProjectCardRenderer;
  openPath: ReturnType<typeof setupCardOpener>;
}

// Open editors can retain their earlier configurations. Reuse the field and
// widget definitions for the same version, but always mount through the current
// plugin. A closed editor must not keep an unused extension or plugin alive.
const PREVIEW = Symbol.for("molbio.livePreview.1");
class PreviewExtensions {
  current?: CardRenderers;
  readonly extensions: Extension = [
    parseVisibleBlocks(),
    inventoryNoteLivePreview(editorLivePreviewField, (el, view) => this.current?.inventory(el, view) ?? (() => {})),
    projectEntriesLivePreview((el, project) => this.current?.project(el, project) ?? (() => {})),
    plasmidSetupLivePreview(editorLivePreviewField, (el, view) => {
      drawPlasmidSetupCard(el, () => this.current?.openPath(view.state.field(editorInfoField, false)?.file?.path));
    }),
  ];

  constructor(readonly version: string) {}
}

export function registerLivePreview(plugin: Pick<Plugin, "app" | "manifest" | "register" | "registerEditorExtension">, open: (file: TFile) => void): void {
  const { app, manifest } = plugin;
  const host = app as { [PREVIEW]?: WeakRef<PreviewExtensions> };
  const previous = host[PREVIEW]?.deref();
  const preview = previous?.version === manifest.version ? previous : new PreviewExtensions(manifest.version);
  host[PREVIEW] = new WeakRef(preview);
  const renderers: CardRenderers = {
    inventory(el, view) {
      const path = view.state.field(editorInfoField, false)?.file?.path;
      return path ? mountInventoryCard(app, el, path, view.state.doc.toString()) : () => {};
    },
    project: (el, project) => mountProjectEntriesCard(app, el, project),
    openPath: setupCardOpener(app, open),
  };
  preview.current = renderers;
  plugin.register(() => {
    if (preview.current === renderers) preview.current = undefined;
  });
  plugin.registerEditorExtension(preview.extensions);
}
