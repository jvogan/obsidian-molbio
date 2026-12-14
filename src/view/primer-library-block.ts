import { MarkdownRenderChild, TFile, type App, type MarkdownPostProcessorContext } from "obsidian";
import { PRIMER_TM_METHOD } from "../plasmid/primer";
import { hasPrimerLibraryList, parsePrimerLibrary, type LibraryPrimer } from "../plasmid/primer-library";
import { primerPlasmidReference } from "../primer-library-file";
import { markdownBodyLines } from "../util/markdown-body-lines";

type Column = "name" | "sequence" | "length" | "tm" | "gc" | "template";
const COLUMNS: Array<[Column, string]> = [
  ["name", "Name"], ["sequence", "Sequence"], ["length", "Length (nt)"], ["tm", "Tm (°C)"],
  ["gc", "GC (%)"], ["template", "Plasmid"],
];
/** The one "Sort by" control of the card layout: each column's short name and what its two directions mean. */
const SORT_WORDS: Record<Column, [string, string, string]> = {
  name: ["Name", "A to Z", "Z to A"], sequence: ["Sequence", "A to Z", "Z to A"],
  length: ["Length", "shortest first", "longest first"], tm: ["Tm", "lowest first", "highest first"],
  gc: ["GC", "lowest first", "highest first"], template: ["Plasmid", "A to Z", "Z to A"],
};

/** A value a primer lacks: nothing saved, an empty string, or a number that is not finite. */
const isMissing = (v: string | number | undefined): boolean => v === undefined || v === "" || typeof v === "number" && !Number.isFinite(v);

/** A notice only: these bytes are never adopted, edited or used as records. */
export function hasOlderPrimerTable(source: string): boolean {
  if (!hasPrimerLibraryList(source)) return false;
  const lines = markdownBodyLines(source);
  return lines.some((line, index) => {
    const next = lines[index + 1];
    if (!line.active || !next?.active || !line.content.includes("|")) return false;
    const cells = (text: string) => text.trim().replace(/^\||\|$/g, "").split(/(?<!\\)\|/).map(cell => cell.trim());
    const header = cells(line.content), separator = cells(next.content);
    if (header.length !== separator.length || !separator.every(cell => /^:?-{3,}:?$/.test(cell))) return false;
    let before = index - 1;
    while (before >= 0 && !lines[before].content.trim()) before--;
    const marked = before >= 0 && /^\s*<!--\s*molbio\s*:\s*primer-library-mirror\s*:[\s\S]*?-->\s*$/i.test(lines[before].content);
    return marked || header.join("|") === "Name|Sequence|Tm|GC%|Purpose"
      && next.content.trim() === "|------|----------|----|-----|---------|";
  });
}

/** Text in parts with a line-break chance between them, so a cell wraps between parts and never inside one. */
function breakable(el: HTMLElement, parts: string[]): void {
  parts.forEach((part, i) => {
    if (i) el.createEl("wbr");
    el.append(part);
  });
}

/** Read the containing note, never the block's text or metadata-cache snapshot. */
export function renderPrimerLibraryBlock(el: HTMLElement, ctx: MarkdownPostProcessorContext, app: App): void {
  ctx.addChild(new PrimerLibraryBlock(el, app, ctx.sourcePath));
}

export class PrimerLibraryBlock extends MarkdownRenderChild {
  private app: App;
  private sourcePath: string;
  private file: TFile | null = null;
  private generation = 0;
  private stopped = false;
  private sort: Column = "name";
  private ascending = true;
  private fit: { measure: () => void; observer: ResizeObserver | null } | null = null;

  constructor(el: HTMLElement, app: App, sourcePath: string) {
    super(el);
    this.app = app;
    this.sourcePath = sourcePath;
  }

  onload(): void {
    this.stopped = false;
    this.containerEl.addClass("molbio-primer-note-view");
    this.registerEvent(this.app.vault.on("modify", file => {
      if (file.path === this.sourcePath) void this.refresh();
    }));
    this.registerEvent(this.app.vault.on("rename", (file, oldPath) => {
      if (file === this.file || oldPath === this.sourcePath) {
        this.sourcePath = file.path;
        void this.refresh();
      }
    }));
    this.registerEvent(this.app.vault.on("delete", file => {
      if (file === this.file || file.path === this.sourcePath) {
        this.generation++;
        this.containerEl.setText("This primer note was deleted.");
      }
    }));
    const cssChange = this.app.workspace.on?.("css-change", () => this.fit?.measure());
    if (cssChange) this.registerEvent(cssChange);
    void this.refresh();
  }

  onunload(): void {
    this.stopped = true;
    this.generation++;
    this.fit?.observer?.disconnect();
    this.fit = null;
  }

  private async refresh(): Promise<void> {
    const generation = ++this.generation;
    const file = this.app.vault.getAbstractFileByPath(this.sourcePath);
    if (!(file instanceof TFile)) { this.containerEl.setText("Open the primer note to view its library."); return; }
    this.file = file;
    try {
      const source = await this.app.vault.read(file);
      if (this.stopped || generation !== this.generation) return;
      this.draw(parsePrimerLibrary(source).primers, hasOlderPrimerTable(source));
    } catch {
      if (!this.stopped && generation === this.generation) this.containerEl.setText("Could not read this primer note. Reopen it to try again.");
    }
  }

  private draw(primers: LibraryPrimer[], olderTable: boolean): void {
    const el = this.containerEl;
    const focused = el.querySelector<HTMLButtonElement>("button:focus")?.dataset.column;
    const sortFocused = !!el.querySelector(".molbio-primer-note-sort select:focus");
    el.empty();
    if (olderTable) el.createEl("p", { cls: "molbio-primer-note-notice", text: "This note also has a static table that does not update automatically." });
    if (!primers.length) {
      el.createEl("p", { cls: "molbio-primer-note-empty", text: "No primers saved in this note yet." });
      return;
    }
    const plasmidPaths = new Map(primers.map(primer => [primer, primerPlasmidReference(primer)]));
    const hasTemplate = primers.some(p => p.templateName || plasmidPaths.get(p));
    const columns = COLUMNS.filter(([column]) => hasTemplate || column !== "template");
    if (!columns.some(([column]) => column === this.sort)) { this.sort = "name"; this.ascending = true; }
    const scroll = el.createDiv({ cls: "molbio-primer-note-scroll", attr: { tabindex: "0", role: "region", "aria-label": "Saved primers" } });
    // In the card layout (CSS `.is-stacked`) this is the only way to sort; with the table it stays out of sight.
    // One primer has nothing to sort.
    let sortSelect: HTMLSelectElement | null = null;
    if (primers.length > 1) {
      const sortBar = scroll.createEl("label", { cls: "molbio-primer-note-sort" });
      sortBar.createEl("span", { text: "Sort by" });
      const select = sortBar.createEl("select", { cls: "dropdown" });
      for (const [column] of columns) {
        const [name, up, down] = SORT_WORDS[column];
        select.createEl("option", { text: `${name}, ${up}`, attr: { value: `${column}:up` } });
        select.createEl("option", { text: `${name}, ${down}`, attr: { value: `${column}:down` } });
      }
      select.addEventListener("change", () => {
        const [column, direction] = select.value.split(":");
        this.sort = column as Column;
        this.ascending = direction === "up";
        renderRows();
      });
      sortSelect = select;
    }
    const table = scroll.createEl("table");
    const caption = table.createEl("caption", { text: "Primer library" });
    caption.createEl("span", { cls: "molbio-primer-note-count", text: `${primers.length} ${primers.length === 1 ? "primer" : "primers"}` });
    const headers = table.createEl("thead").createEl("tr");
    const body = table.createEl("tbody");
    const value = (p: LibraryPrimer, column: Column): string | number | undefined => column === "length" ? p.sequence.length
      : column === "template" ? p.templateName || plasmidPaths.get(p)?.split("/").at(-1)?.replace(/\.md$/i, "") : p[column];
    const renderRows = () => {
      body.empty();
      const sorted = [...primers].sort((a, b) => {
        const av = value(a, this.sort), bv = value(b, this.sort);
        const am = isMissing(av), bm = isMissing(bv);
        if (am || bm) return am === bm ? 0 : am ? 1 : -1;
        return (typeof av === "number" && typeof bv === "number" ? av - bv : String(av).localeCompare(String(bv), undefined, { numeric: true })) * (this.ascending ? 1 : -1);
      });
      for (const primer of sorted) {
        const row = body.createEl("tr");
        for (const [column] of columns) {
          const raw = value(primer, column);
          const missing = isMissing(raw);
          const cell = row.createEl("td", { attr: missing ? { "data-column": column, "data-empty": "true" } : { "data-column": column } });
          const text = missing ? "—"
            : typeof raw === "number" && (column === "tm" || column === "gc") ? raw.toFixed(1) : String(raw);
          const path = column === "template" ? plasmidPaths.get(primer) : undefined;
          if (column === "sequence") breakable(cell.createEl("code"), text.match(/[\s\S]{1,10}/g) ?? []);
          else if (column === "name") breakable(cell, text.split(/(?<=[_-])/));
          else if (path && !missing) {
            const link = cell.createEl("a", { text, cls: "internal-link", attr: { href: "#", "data-href": path } });
            link.addEventListener("click", event => { event.preventDefault(); void this.app.workspace.openLinkText(path, this.sourcePath); });
          } else cell.setText(text);
        }
      }
      if (!sortSelect) return;
      sortSelect.value = `${this.sort}:${this.ascending ? "up" : "down"}`;
      for (const header of Array.from(headers.children)) {
        header.setAttribute("aria-sort", (header as HTMLElement).dataset.column === this.sort ? this.ascending ? "ascending" : "descending" : "none");
      }
    };
    for (const [column, title] of columns) {
      const th = headers.createEl("th", { attr: { scope: "col", "data-column": column } });
      if (!sortSelect) { th.setText(title); continue; }
      const button = th.createEl("button", { text: title, attr: { type: "button", "data-column": column, "aria-label": `Sort by ${title}` } });
      button.addEventListener("click", () => {
        this.ascending = this.sort === column ? !this.ascending : true;
        this.sort = column;
        renderRows();
      });
    }
    renderRows();
    const tmNote = el.createEl("details", { cls: "molbio-primer-tm-method" });
    tmNote.createEl("summary", { text: "Tm method" });
    // A saved or imported Tm keeps whatever conditions it was recorded under, so the rows never claim this method.
    tmNote.createEl("p", { text: `Tm values MolBio calculates use ${PRIMER_TM_METHOD} A Tm saved or imported with a primer is shown as recorded; its conditions may differ.` });
    // Measure before the first paint and again on CSS changes or a new pane width.
    this.fit?.observer?.disconnect();
    let width = -1;
    const measure = () => {
      if (!el.contains(scroll)) return;
      const was = scroll.classList.contains("is-stacked");
      const active = el.ownerDocument?.activeElement ?? null;
      scroll.classList.remove("is-stacked");
      width = scroll.clientWidth;
      const stacked = table.offsetWidth > width;
      scroll.classList.toggle("is-stacked", stacked);
      // Each layout hides the other's sort control: a control that had focus hands it to its counterpart for the same column.
      if (stacked !== was && active && scroll.contains(active)) {
        if (stacked) { if (active.tagName === "BUTTON") sortSelect?.focus(); }
        else if (active === sortSelect) headers.querySelector<HTMLButtonElement>(`button[data-column="${this.sort}"]`)?.focus();
      }
    };
    const Observer = el.ownerDocument?.defaultView?.ResizeObserver;
    const observer = Observer ? new Observer(() => { if (scroll.clientWidth !== width) measure(); }) : null;
    this.fit = { measure, observer };
    observer?.observe(scroll);
    measure();
    if (focused || sortFocused) {
      (scroll.classList.contains("is-stacked") ? sortSelect : headers.querySelector<HTMLButtonElement>(`button[data-column="${focused ?? this.sort}"]`))?.focus();
    }
  }
}
