/**
 * In a note whose properties say it is a plasmid but that has no
 * map yet, one quiet line and "Add sequence…" open the note's body, in Live
 * Preview and Reading view, the way an inventory note opens with its card.
 * The file is never changed by drawing the card; the card goes as soon as
 * the note has a plasmid block, and comes back if the block is removed.
 */
import { type EditorState, type Extension, StateField } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, WidgetType } from "@codemirror/view";
import { trackMarkdownChildren } from "./markdown-child-lifetime";
import { MarkdownRenderChild, TFile, type App, type MarkdownPostProcessorContext } from "obsidian";
import { plasmidNoteNeedsSequence } from "./plasmid-note-setup";
import { plasmidBlockRanges } from "./plasmid/feature-yaml";
import { notify } from "./util/notify";
import { computeVaultRevision } from "./vault-revision";
import type { SequenceRecoveryTarget } from "./view/sequence-recovery-modal";
import { drawPlasmidSetupCard } from "./view/ui-utils";

export { drawPlasmidSetupCard } from "./view/ui-utils";

const FRONTMATTER = /^\uFEFF?---[ \t]*\r?\n(?:[\s\S]*?\r?\n)?---[ \t]*(?:\r?\n|$)/;

/** Where the note's body starts (after its front matter), or null when the card does not belong. */
export function plasmidSetupCardOffset(text: string): number | null {
  if (!plasmidNoteNeedsSequence(text)) return null;
  return FRONTMATTER.exec(text)?.[0].length ?? 0;
}

/**
 * Where the card's slot is in Reading view, for any note that opens with
 * properties: before the first section of the body ("prepend"), or after the
 * properties when the note has no body ("append"). Whether the card shows in
 * the slot depends on the note's current text.
 */
export function plasmidSetupCardPlace(text: string, lineStart: number): "prepend" | "append" | null {
  const fm = FRONTMATTER.exec(text);
  if (!fm) return null;
  const at = fm[0].length;
  if (!text.slice(at).trim()) return lineStart === 0 ? "append" : null;
  const lines = text.split("\n");
  const bodyLine = text.slice(0, at).split("\n").length - 1;
  return lineStart >= bodyLine && lines.slice(bodyLine, lineStart).every((line) => !line.trim()) ? "prepend" : null;
}

/** The slot, only when the note needs its sequence now. */
export function plasmidSetupCardSection(text: string, lineStart: number): "prepend" | "append" | null {
  return plasmidNoteNeedsSequence(text) ? plasmidSetupCardPlace(text, lineStart) : null;
}

/** Draws the card into `el`. */
export type PlasmidSetupCardRenderer = (el: HTMLElement, view: EditorView) => void;

class SetupCardWidget extends WidgetType {
  readonly render: PlasmidSetupCardRenderer;
  constructor(render: PlasmidSetupCardRenderer) { super(); this.render = render; }
  // One card per note: typing elsewhere in the note keeps the same element.
  eq(): boolean { return true; }
  toDOM(view: EditorView): HTMLElement {
    const el = document.createElement("div");
    this.render(el, view);
    return el;
  }
  ignoreEvent(): boolean { return true; }
}

// Cheap check first: only a note that opens with properties can say it is a plasmid.
function cardOffset(state: EditorState): number | null {
  return /^\uFEFF?---/.test(state.doc.sliceString(0, 8)) ? plasmidSetupCardOffset(state.doc.toString()) : null;
}

/** In Live Preview, a plasmid note without a map opens with the card. Source mode shows the text alone. */
export function plasmidSetupLivePreview(livePreview: StateField<boolean>, render: PlasmidSetupCardRenderer): Extension {
  const decorate = (state: EditorState, at: number | null): DecorationSet =>
    at === null || !state.field(livePreview, false)
      ? Decoration.none
      : Decoration.set([Decoration.widget({ widget: new SetupCardWidget(render), block: true, side: -1 }).range(at)]);
  const make = (state: EditorState, at = cardOffset(state)) => ({ at, deco: decorate(state, at) });
  return StateField.define<{ at: number | null; deco: DecorationSet }>({
    create: (state) => make(state),
    update: (value, tr) => tr.docChanged ? make(tr.state)
      : tr.state.field(livePreview, false) !== tr.startState.field(livePreview, false) ? make(tr.state, value.at) : value,
    provide: (field) => EditorView.decorations.from(field, (value) => value.deco),
  });
}

/** A rendered length-only map recovers its own block in the source note. */
export function drawLengthOnlyPlasmidSetupCard(
  app: App, el: HTMLElement, ctx: MarkdownPostProcessorContext, mapSource: string,
  openAddSequence: (file: TFile, target: SequenceRecoveryTarget) => void,
): void {
  const path = ctx.sourcePath;
  const file = app.vault.getAbstractFileByPath(path);
  if (!(file instanceof TFile)) return;
  const section = ctx.getSectionInfo(el.parentElement ?? el);
  if (!section) return;
  const { text, lineStart, lineEnd } = section;
  const normalizeNewlines = (value: string) => value.replace(/\r\n/g, "\n");
  const block = [...plasmidBlockRanges(text)].find(range => range.openLine === lineStart);
  if (!block || lineEnd < block.closeLine
    || normalizeNewlines(text.slice(block.bodyStart, block.bodyEnd)).trim() !== normalizeNewlines(mapSource).trim()) return;
  drawPlasmidSetupCard(el, () => {
    void app.vault.read(file).then(current => {
      if (file.path !== path || normalizeNewlines(current) !== normalizeNewlines(text)) {
        notify.warn("The note changed before Add sequence could open. Reopen the note and try again.");
        return;
      }
      if (el.isConnected) openAddSequence(file, { path, revision: computeVaultRevision(current), openLine: block.openLine });
    }).catch(error => notify.error("Add sequence", error));
  }, "length-only");
}

export function setupCardOpener(app: App, open: (file: TFile) => void) {
  return (path: string | undefined) => {
    const file = path ? app.vault.getAbstractFileByPath(path) : null;
    if (file instanceof TFile) open(file);
  };
}

interface SetupCardHost {
  app: App;
  register(callback: () => void): void;
  registerMarkdownPostProcessor(processor: (el: HTMLElement, ctx: MarkdownPostProcessorContext) => void): unknown;
}

/**
 * Mounts the card in Reading view. `openAddSequence` gets
 * the note the card was clicked in, resolved on the click so a renamed note
 * still gets its own dialog.
 */
export function registerPlasmidSetupCard(host: SetupCardHost, openAddSequence: (file: TFile) => void): void {
  const open = setupCardOpener(host.app, openAddSequence);
  const attachChild = trackMarkdownChildren(host);
  host.registerMarkdownPostProcessor((el, ctx) => {
    const info = ctx.getSectionInfo(el);
    const place = info ? plasmidSetupCardPlace(info.text, info.lineStart) : null;
    if (!info || !place) return;
    const card = createDiv();
    drawPlasmidSetupCard(card, () => open(ctx.sourcePath));
    // Reading view keeps an unchanged section's element: show or drop the card as the note gains or loses its map.
    const sync = (text: string) => {
      if (!plasmidNoteNeedsSequence(text)) card.remove();
      else if (!card.isConnected) {
        if (place === "append") el.append(card);
        else el.prepend(card);
      }
    };
    sync(info.text);
    const child = new MarkdownRenderChild(el);
    child.registerEvent(host.app.metadataCache.on("changed", (file, data) => {
      if (file.path === ctx.sourcePath) sync(data);
    }));
    child.register(() => card.remove());
    attachChild(ctx, child);
  });
}
