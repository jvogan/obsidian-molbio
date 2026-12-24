import { viewAction } from "./view-action";
import { ItemView, Keymap, setIcon, type TFile, type WorkspaceLeaf } from "obsidian";
import { isGeneratedFolderPath } from "../molbio-folders";
import { noteDisplayName } from "../notebook-classify";
import { isRepairStubFrontmatter } from "../notebook-repair-policy";
import {
  SAMPLE_CLONING_FILENAME, SAMPLE_DIGEST_FILENAME, SAMPLE_FP_MSA_FILENAME, SAMPLE_INVENTORY_FILENAME, SAMPLE_MSA_FILENAME, SAMPLE_PROJECT_FILENAME, SAMPLE_SANGER_MSA_FILENAME,
} from "../sample-notebook-notes";
import { matchesSampleExample } from "../sample-tour";
import { notify } from "../util/notify";
import type { VaultNoteIndex, VaultNoteIndexEntry } from "../vault-note-index";
import { attachFileRowConventions } from "./file-row-conventions";
import { HOME_CONTINUE_LIMIT, homeRowTitle, repeatedTitles } from "./home-model";
import { VIEW_TYPE_HOME } from "./home-view";
import { dispatchCommand } from "./modal-footer-actions";
import { extractWorkbenchMsaBlockSlices } from "./molecular-workbench-msa-block-parser";
import { openReceiptFile } from "./molecular-workbench-navigation";
import { requestMsaAlignmentTab } from "./msa-result-overview";
import { isLinkableProject } from "./notebook-entry-links";
import { VIEW_TYPE_INVENTORY, VIEW_TYPE_NOTEBOOK_HOME, type NotebookPageTarget } from "./page-scale-views";
import { projectEntryCounts, projectNavigatorContents, retainProjectLinks } from "./project-entries-card";

export const PROJECT_NAVIGATOR_VIEW_TYPE = "molbio-project-navigator";

export interface ProjectNavigatorHost {
  vaultNoteIndex: VaultNoteIndex;
  activateHomeView(): Promise<void>;
  activateNotebookHomeView(target?: NotebookPageTarget): Promise<void>;
  activateInventoryView(): Promise<void>;
  openSamples(): void | Promise<void>;
}

interface NamedNote { file: TFile; name: string; icon?: string; viewer?: "msa" | "canvas" }
interface ExpandedProject {
  entries: NamedNote[];
  results: NamedNote[];
  stocks: NamedNote[];
  limits: { entries: number; results: number; stocks: number };
}

const PROJECT_PAGE = 24;
const SAMPLE_RESULTS = [
  [SAMPLE_MSA_FILENAME, "Origin of Replication MSA"],
  [SAMPLE_FP_MSA_FILENAME, "Fluorescent Protein MSA"],
  [SAMPLE_SANGER_MSA_FILENAME, "pUC19 MCS Sanger Review"],
  [SAMPLE_CLONING_FILENAME, "Cloning scheme"],
  [SAMPLE_DIGEST_FILENAME, "Digest report"],
] as const;
const PROJECT_SCOPE = { includeExports: false, excludeShareExports: true };
const PAGE_KEYS = new Map([
  [VIEW_TYPE_HOME, "home"],
  [VIEW_TYPE_NOTEBOOK_HOME, "notebook"],
  [VIEW_TYPE_INVENTORY, "inventory"],
]);

// A plain pairwise alignment can have the same Notebook kind as a saved MSA.
const savedAlignments = new WeakMap<VaultNoteIndexEntry, "msa" | "note" | undefined>();
function resultType(note: VaultNoteIndexEntry | null): "note" | "canvas" | "msa" | undefined {
  if (!note) return;
  if (note.file.extension === "canvas") return "canvas";
  const kind = note.notebookKind;
  if (kind !== "operation-report" && kind !== "result" && kind !== "msa") return;
  if (note.frontmatter?.["molbio-template-label"] || isRepairStubFrontmatter(note.frontmatter)) return;
  if (kind !== "msa") return "note";
  if (!savedAlignments.has(note)) {
    const slices = extractWorkbenchMsaBlockSlices(note.sourceText ?? "");
    const resolved = slices.some(block => block.kind === "molbio-msa")
      ? "msa"
      : slices.some(block => block.kind === "molbio-sanger-msa")
        ? "note"
        : undefined;
    savedAlignments.set(note, resolved);
  }
  return savedAlignments.get(note);
}

function projectResults(index: VaultNoteIndex, project: TFile, linked: ReadonlySet<string>): NamedNote[] {
  const results = new Map<string, NamedNote>();
  const add = (path: string, label?: string) => {
    if (results.has(path)) return;
    const note = index.get(path);
    const type = resultType(note);
    if (!note || !type || !index.isInScope(path, PROJECT_SCOPE)) return;
    results.set(path, {
      file: note.file,
      name: label ?? noteDisplayName(note).title,
      icon: type === "msa" ? "align-start-horizontal" : type === "canvas" ? "layout-dashboard" : "file-chart-column",
      viewer: type === "note" ? undefined : type,
    });
  };
  // An earlier sample project may predate the Canvas or alignment. Verify both
  // the project and each example before offering shortcuts outside its saved links.
  if (project.name === SAMPLE_PROJECT_FILENAME && isGeneratedFolderPath(project.path, "Samples")) {
    const folder = project.path.slice(0, -project.name.length - 1);
    const source = index.get(project.path)?.sourceText ?? "";
    const reference = /\[\[([^\]|\\]+)\\?\|pUC19\]\]/.exec(source)?.[1];
    if (reference && matchesSampleExample(SAMPLE_PROJECT_FILENAME, source, folder, reference)) {
      for (const [name, label] of SAMPLE_RESULTS) {
        const path = `${folder}/${name}`;
        const target = index.get(path)?.sourceText;
        if (target && matchesSampleExample(name, target, folder, reference)) add(path, label);
      }
    }
  }
  for (const path of linked) add(path);
  return [...results.values()];
}

function button(parent: HTMLElement, icon: string, label: string, key: string, action?: () => void | Promise<void>) {
  const el = parent.createEl("button", { cls: "molbio-nav-row", attr: { type: "button" } });
  el.dataset.navKey = key;
  setIcon(el.createSpan({ cls: "molbio-nav-icon", attr: { "aria-hidden": "true" } }), icon);
  el.createSpan({ cls: "molbio-nav-label", text: label });
  if (action) el.addEventListener("click", viewAction(label, action));
  return el;
}

function count(parent: HTMLElement, value: number) {
  return parent.createSpan({ cls: "molbio-nav-count", text: String(value) });
}

function describe(el: HTMLElement, note: NamedNote, repeated: ReadonlySet<string>) {
  el.title = note.file.path;
  if (repeated.has(note.name)) {
    el.querySelector(".molbio-nav-label")?.createSpan({ cls: "molbio-nav-path", text: note.file.path });
  }
}

/** A dockable launcher. Only expanded projects need more than an indexed title and member count. */
export class ProjectNavigatorView extends ItemView {
  private list!: HTMLElement;
  private search!: HTMLInputElement;
  private total!: HTMLElement;
  private projects: NamedNote[] = [];
  private expanded = new Map<TFile, ExpandedProject>();
  private limit = PROJECT_PAGE;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private stop?: () => void;
  private signature = "";

  constructor(leaf: WorkspaceLeaf, private readonly host: ProjectNavigatorHost) {
    super(leaf);
    this.navigation = false;
  }

  getViewType() { return PROJECT_NAVIGATOR_VIEW_TYPE; }
  getDisplayText() { return "Project sidebar"; }
  getIcon() { return "folders"; }

  override async onOpen(): Promise<void> {
    const root = this.contentEl;
    root.addClass("molbio-project-navigator");
    root.createDiv({ cls: "molbio-nav-title", text: "MolBio", attr: { role: "heading", "aria-level": "2" } });
    const nav = root.createEl("nav", { cls: "molbio-nav-links", attr: { "aria-label": "MolBio" } });
    button(nav, "house", "Home", "home", () => this.host.activateHomeView());
    button(nav, "notebook-text", "Notebook", "notebook", () => this.host.activateNotebookHomeView());
    button(nav, "test-tubes", "Inventory", "inventory", () => this.host.activateInventoryView());
    button(nav, "flask-conical", "Samples", "samples", () => this.host.openSamples());

    const head = root.createDiv({ cls: "molbio-nav-heading" });
    head.createEl("strong", { text: "Projects" });
    this.total = count(head, 0);
    this.total.hidden = true;
    button(head, "plus", "New project", "new-project", () => {
      dispatchCommand(this.app, "new-project-record", "New project");
    });
    this.search = root.createEl("input", { cls: "molbio-nav-search", attr: {
      type: "search", placeholder: "Find a project", "aria-label": "Find a project",
    } });
    this.search.hidden = true;
    this.search.addEventListener("input", () => {
      this.limit = PROJECT_PAGE;
      this.render();
    });
    this.list = root.createDiv({ cls: "molbio-nav-list" });
    this.list.addEventListener("keydown", event => this.moveFocus(event));

    const index = this.host.vaultNoteIndex;
    const schedule = () => {
      if (this.timer !== undefined || !index.readyState || this.total.hidden) return;
      this.timer = setTimeout(() => {
        this.timer = undefined;
        this.refresh();
      }, 120);
    };
    const release = retainProjectLinks(this.app, schedule);
    const unsubscribe = index.subscribe(schedule);
    // A stock or result backlink can resolve without changing either note's project property.
    const resolve = this.app.metadataCache.on("resolve", () => { if (this.expanded.size) schedule(); });
    const workspace = this.app.workspace;
    const sync = () => this.syncCurrent();
    const workspaceRefs = [workspace.on("active-leaf-change", sync), workspace.on("file-open", sync),
      workspace.on("layout-change", sync)];
    this.stop = () => {
      for (const ref of workspaceRefs) workspace.offref(ref);
      this.app.metadataCache.offref(resolve);
      unsubscribe();
      release();
    };
    this.syncCurrent();
    void this.loadProjects();
  }

  override async onClose(): Promise<void> {
    this.stop?.();
    this.stop = undefined;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.expanded.clear();
    this.projects = [];
    this.limit = PROJECT_PAGE;
    this.signature = "";
    this.contentEl.empty();
  }

  /** Sidebar focus and background opens leave the current main tab unchanged. */
  private syncCurrent(): void {
    const leaf = this.app.workspace.getMostRecentLeaf();
    const type = leaf?.view.getViewType();
    const page = type && PAGE_KEYS.get(type);
    const path = type === "markdown" || type === "canvas" ? leaf?.getViewState().state?.file
      : type === "molbio-msa-alignment-view" ? leaf?.getViewState().state?.report : null;
    this.contentEl.querySelectorAll<HTMLButtonElement>(".molbio-nav-row").forEach(row => {
      const active = page ? row.dataset.navKey === page : !!path && row.dataset.path === path;
      if (active === row.hasAttribute("aria-current")) return;
      if (active) row.setAttribute("aria-current", "page");
      else row.removeAttribute("aria-current");
    });
  }

  private async loadProjects(): Promise<void> {
    const list = this.list;
    list.setText("Loading projects…");
    try {
      await this.host.vaultNoteIndex.ensureReady();
      if (this.stop && this.list === list) this.refresh();
    } catch (error) {
      if (!this.stop || this.list !== list) return;
      list.setText("Couldn’t load projects.");
      button(list, "refresh-cw", "Try again", "retry", () => this.loadProjects());
      notify.error("Load projects", error);
    }
  }

  private refresh(): void {
    const notes = this.host.vaultNoteIndex.query(PROJECT_SCOPE);
    const projects = notes.flatMap(note => {
      if (note.notebookKind !== "project" || !isLinkableProject(note.frontmatter)) return [];
      return [{ file: note.file, name: homeRowTitle(noteDisplayName(note).title, note.file.parent?.path) }];
    }).sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }) || a.file.path.localeCompare(b.file.path));
    const present = new Set(projects.map(project => project.file));
    if (this.projects.some(({ file }) => !present.has(file))) this.signature = "";
    for (const [file, previous] of this.expanded) {
      if (!present.has(file)) this.expanded.delete(file);
      else this.expand(file, previous.limits);
    }
    if (!this.projects.length && projects.length === 1) this.expand(projects[0].file);
    this.projects = projects;
    this.total.hidden = false;
    this.total.setText(String(projects.length));
    this.render();
  }

  private expand(file: TFile, limits = { entries: HOME_CONTINUE_LIMIT, results: HOME_CONTINUE_LIMIT, stocks: HOME_CONTINUE_LIMIT }): void {
    const contents = projectNavigatorContents(this.app, file);
    const results = projectResults(this.host.vaultNoteIndex, file, contents.linked);
    const resultFiles = new Set(results.map(item => item.file));
    const entries: NamedNote[] = contents.entries.filter(item => !resultFiles.has(item.file));
    // The sample table belongs to the project's entries. Its fictional rows never count as stocks.
    if (file.name === SAMPLE_PROJECT_FILENAME) {
      const folder = file.path.slice(0, -file.name.length - 1);
      const table = entries.find(item => item.file.path === `${folder}/${SAMPLE_INVENTORY_FILENAME}`);
      const source = table && this.host.vaultNoteIndex.get(table.file.path)?.sourceText;
      if (table && source && matchesSampleExample(SAMPLE_INVENTORY_FILENAME, source, folder, "")) {
        table.name = "Sample inventory (example)";
        table.icon = "boxes";
        // Read the notebook example first, followed by its reference table.
        entries.splice(entries.indexOf(table), 1);
        entries.push(table);
      }
    }
    this.expanded.set(file, { limits, stocks: contents.stocks, entries, results });
  }

  private render(nextKey?: string): void {
    const term = this.search.value.trim().toLocaleLowerCase();
    this.search.hidden = !term && this.projects.length <= HOME_CONTINUE_LIMIT;
    const matches = this.projects.filter(({ name, file }) => !term || name.toLocaleLowerCase().includes(term)
      || file.path.toLocaleLowerCase().includes(term));
    const visible = matches.slice(0, this.limit);
    this.total.parentElement?.toggleClass("molbio-nav-partial", visible.length < this.projects.length);
    const repeated = repeatedTitles(this.projects.map(project => project.name));
    const counts = projectEntryCounts(this.app, visible.map(({ file }) => file.path),
      path => !resultType(this.host.vaultNoteIndex.get(path)));

    // Unrelated edits must not interrupt a click or a drag in the sidebar.
    const identity = ({ file, name, viewer, icon }: NamedNote) => [file.path, name, viewer, icon];
    const signature = JSON.stringify([this.projects.length, matches.length, visible.map(project => {
      const detail = this.expanded.get(project.file);
      return [identity(project), repeated.has(project.name), counts.get(project.file.path),
        detail && [detail.limits, detail.entries.map(identity), detail.results.map(identity), detail.stocks.map(identity)]];
    })]);
    if (signature === this.signature) return;
    this.signature = signature;
    const active = this.list.ownerDocument.activeElement;
    const focus = this.list.contains(active) ? nextKey ?? active?.getAttribute("data-nav-key") : null;
    const scroll = this.contentEl.scrollTop;
    this.list.empty();
    if (!this.projects.length) {
      this.list.createDiv({ cls: "molbio-nav-hint", text: "Create a project to group entries and stocks." });
    } else if (!matches.length) {
      this.list.createDiv({ cls: "molbio-nav-hint", text: "No matching projects." });
      button(this.list, "x", "Clear search", "clear", () => {
        this.search.value = "";
        this.render();
        this.search.focus();
      });
    }
    for (const project of visible) this.renderProject(project, counts.get(project.file.path) ?? 0, repeated);
    if (matches.length > visible.length) {
      button(this.list, "chevron-down", "Show more projects", "more", () => {
        this.limit += PROJECT_PAGE;
        this.render(matches[visible.length].file.path);
      });
    }
    this.syncCurrent();
    this.contentEl.scrollTop = scroll;
    if (focus) {
      const controls = Array.from(this.list.querySelectorAll("button"));
      controls.find(el => el.dataset.navKey === focus)?.focus({ preventScroll: true });
    }
  }

  private renderProject(project: NamedNote, size: number, repeated: ReadonlySet<string>): void {
    const { file, name } = project;
    const path = file.path;
    const details = this.expanded.get(file);
    const row = this.list.createDiv({ cls: "molbio-nav-project" });
    const toggle = button(row, details ? "chevron-down" : "chevron-right", name, path, () => {
      if (!this.expanded.delete(file)) this.expand(file);
      this.render();
    });
    toggle.setAttribute("aria-expanded", String(!!details));
    const label = repeated.has(name) ? `${name} (${path})` : name;
    toggle.setAttribute("aria-label", `${label}, ${size} ${size === 1 ? "entry" : "entries"}`);
    describe(toggle, project, repeated);
    if (!details) {
      toggle.createSpan({ cls: "molbio-nav-count", text: `${size} ${size === 1 ? "entry" : "entries"}` });
      return;
    }

    const children = row.createDiv({ cls: "molbio-nav-children" });
    const actions = children.createDiv({ cls: "molbio-nav-actions" });
    const overview = this.note(actions, file, "file-text", "Overview", `overview:${path}`);
    overview.setAttribute("aria-label", `Open project overview for ${label}`);
    const add = button(actions, "plus", "New entry", `new:${path}`, async () => {
      const { NotebookEntryModal } = await import("./notebook-entry-modal");
      if (!this.stop) return;
      if (this.app.vault.getFileByPath(path) !== file || !isLinkableProject(this.app.metadataCache.getFileCache(file)?.frontmatter)) {
        notify.warn("This project changed. Pick it again");
        return;
      }
      new NotebookEntryModal(this.app, undefined, undefined, { project: file }).open();
    });
    add.setAttribute("aria-label", `New entry in ${label}`);
    for (const key of ["entries", "results", "stocks"] as const) {
      const items = details[key];
      if (!items.length && key !== "stocks") continue;
      const group = { entries: "Entries", results: "Results", stocks: "Linked stocks" }[key];
      const heading = children.createDiv({ cls: "molbio-nav-group", text: group });
      count(heading, items.length);
      // The count is the only total a person sees while the list shows part of it.
      heading.toggleClass("molbio-nav-partial", items.length > details.limits[key]);
      if (key === "stocks" && !items.length) {
        const help = heading.createEl("button", {
          cls: "clickable-icon",
          attr: { type: "button", "aria-label": "How to link stocks", "aria-expanded": "false" },
        });
        setIcon(help, "circle-help");
        const hint = heading.createSpan({ cls: "molbio-nav-stock-help" });
        hint.hidden = true;
        help.addEventListener("click", () => {
          hint.hidden = !hint.hidden;
          hint.textContent = hint.hidden ? "" : "Choose New entry, then select a stock in Linked materials.";
          help.setAttribute("aria-expanded", String(!hint.hidden));
        });
      }
      const duplicates = repeatedTitles(items.map(item => item.name));
      for (const item of items.slice(0, details.limits[key])) {
        const icon = item.icon ?? (key === "entries" ? "notebook-pen" : "test-tube");
        const link = this.note(children, item.file, icon, item.name, JSON.stringify([path, key, item.file.path]), item.viewer);
        describe(link, item, duplicates);
      }
      if (items.length > details.limits[key]) {
        button(children, "chevron-down", `Show more ${key}`, `more-${key}:${path}`, () => {
          const next = items[details.limits[key]];
          details.limits[key] += HOME_CONTINUE_LIMIT;
          this.render(JSON.stringify([path, key, next.file.path]));
        });
      }
    }
  }

  private note(parent: HTMLElement, file: TFile, icon: string, label: string, key: string, viewer?: NamedNote["viewer"]) {
    const row = button(parent, icon, label, key);
    row.title = file.path;
    attachFileRowConventions(this.app, row, () => this.app.vault.getFileByPath(file.path), {
      source: PROJECT_NAVIGATOR_VIEW_TYPE, leaf: this.leaf, hoverParent: this,
      onActivate: event => {
        if (!viewer || Keymap.isModEvent(event)) return;
        const target = this.app.vault.getFileByPath(file.path);
        if (!target) return false;
        const opened = viewer === "msa" ? requestMsaAlignmentTab(target) : openReceiptFile(this.app, target);
        void opened.catch(error => notify.error(`Open ${label}`, error));
        return false;
      },
    });
    return row;
  }

  private moveFocus(event: KeyboardEvent): void {
    if (event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return;
    const controls = Array.from(this.list.querySelectorAll("button"));
    const index = controls.findIndex(el => el === event.target);
    if (index < 0) return;
    const current = controls[index];
    const toggle = current.closest(".molbio-nav-project")?.querySelector<HTMLButtonElement>("[aria-expanded]");
    let next: HTMLButtonElement | undefined;
    switch (event.key) {
      case "Home": next = controls[0]; break;
      case "End": next = controls.at(-1); break;
      case "ArrowUp": next = controls[index - 1]; break;
      case "ArrowDown": next = controls[index + 1]; break;
      case "ArrowLeft":
        if (current !== toggle) next = toggle ?? undefined;
        else if (current.getAttribute("aria-expanded") === "true") current.click();
        break;
      case "ArrowRight":
        if (current !== toggle) return;
        if (current.getAttribute("aria-expanded") === "false") current.click();
        else next = controls[index + 1];
        break;
      default: return;
    }
    event.preventDefault();
    event.stopPropagation();
    next?.focus();
  }
}
