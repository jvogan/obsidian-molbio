import { StateField, type EditorState, type Extension } from "@codemirror/state";
import { Decoration, EditorView, WidgetType } from "@codemirror/view";
import { trackMarkdownChildren } from "./markdown-child-lifetime";
import { MarkdownRenderChild, editorInfoField, editorLivePreviewField, type App, type MarkdownPostProcessorContext, type TFile } from "obsidian";
import { plasmidSetupCardPlace } from "./plasmid-note-setup-card";
import { parseSourceFrontmatter } from "./util/source-frontmatter";
import { entryScope, isLinkableProject } from "./view/notebook-entry-links";
import { mountProjectEntriesCard } from "./view/project-entries-card";

const FRONTMATTER = /^\uFEFF?---[ \t]*\r?\n(?:[\s\S]*?\r?\n)?---[ \t]*(?:\r?\n|$)/;

export function projectEntriesCardOffset(text: string): number | null {
  const header = FRONTMATTER.exec(text)?.[0];
  if (!header) return null;
  const { frontmatter } = parseSourceFrontmatter(header);
  return isLinkableProject(frontmatter) ? header.length : null;
}

export type ProjectCardRenderer = (el: HTMLElement, project: TFile) => () => void;

type ProjectCardEl = HTMLElement & { stop?: () => void };

class ProjectEntriesWidget extends WidgetType {
  constructor(private readonly render: ProjectCardRenderer, private readonly project: TFile) { super(); }
  eq(other: ProjectEntriesWidget): boolean { return other.project === this.project; }
  toDOM(view: EditorView): ProjectCardEl {
    const el: ProjectCardEl = view.dom.ownerDocument.createElement("div");
    el.stop = this.render(el, this.project);
    return el;
  }
  destroy(el: ProjectCardEl): void { el.stop?.(); }
  ignoreEvent(): boolean { return true; }
}

interface ProjectEntriesCardHost {
  app: App;
  register(callback: () => void): void;
  registerMarkdownPostProcessor(processor: (el: HTMLElement, ctx: MarkdownPostProcessorContext) => void): unknown;
}

export function projectEntriesLivePreview(render: ProjectCardRenderer): Extension {
  const decorate = (state: EditorState) => {
    const file = state.field(editorInfoField, false)?.file;
    if (!file || !state.field(editorLivePreviewField, false) || !/^\uFEFF?---/.test(state.doc.sliceString(0, 8))) return Decoration.none;
    const at = projectEntriesCardOffset(state.doc.toString());
    return at === null ? Decoration.none
      : Decoration.set(Decoration.widget({ widget: new ProjectEntriesWidget(render, file), block: true, side: -1 }).range(at));
  };
  return StateField.define({
    create: decorate,
    update: (value, tr) => tr.docChanged
      || tr.state.field(editorLivePreviewField, false) !== tr.startState.field(editorLivePreviewField, false)
      || tr.state.field(editorInfoField, false)?.file !== tr.startState.field(editorInfoField, false)?.file
      ? decorate(tr.state) : value,
    provide: (field) => EditorView.decorations.from(field),
  });
}

export function registerProjectEntriesCard(host: ProjectEntriesCardHost): void {
  const { app } = host;
  const attachChild = trackMarkdownChildren(host);
  host.registerMarkdownPostProcessor((el, ctx) => {
    const info = ctx.getSectionInfo(el);
    if (!info) return;
    const place = plasmidSetupCardPlace(info.text, info.lineStart) ??
      (!FRONTMATTER.test(info.text) && info.lineStart === info.text.split("\n").findIndex((line) => line.trim()) ? "prepend" : null);
    if (!place) return;
    const project = app.vault.getFileByPath(ctx.sourcePath);
    if (!project) return;
    const card = el.ownerDocument.createElement("div");
    let stop: (() => void) | undefined;
    const sync = (isProject: boolean) => {
      const eligible = isProject && entryScope(app)(project.path);
      if (eligible && !stop) {
        if (place === "append") el.append(card);
        else el.prepend(card);
        stop = mountProjectEntriesCard(app, card, project);
      } else if (!eligible && stop) {
        stop();
        stop = undefined;
        card.remove();
      }
    };
    sync(projectEntriesCardOffset(info.text) !== null);
    // Keep the listener with the body section, which Reading view can reuse after a property edit.
    const child = new MarkdownRenderChild(el);
    child.registerEvent(app.metadataCache.on("changed", (file, _data, cache) => {
      if (file.path === project.path) sync(isLinkableProject(cache.frontmatter));
    }));
    child.register(() => sync(false));
    attachChild(ctx, child);
  });
}
