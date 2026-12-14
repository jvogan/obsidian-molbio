import { App, Modal, Setting, TFile } from "obsidian";
import { buildPlainMolBioNotebookMarkdown, parseMolBioNotebookMarkdown, serializeFrontmatterEntries } from "./notebook-schema";
import { buildNotebookTemplateNote, getNotebookTemplateOptions, isStockNotebookDescription, stockNotebookPlaceholderLines } from "./notebook-templates";
import { notify } from "./util/notify";

const ENVELOPE_HEADER = /^<!-- molbio\.cell\.v1 \{/m;
const OMITTED_FRONTMATTER = ["molbio-notebook-schema", "molbio-template"];
let stockCellBodies: ReadonlySet<string> | null = null;

// Exact TSV table bodies from notebook-templates.ts immediately before 7d2fb626.
// Apply that version's plainTemplateBody cleanup before matching parsed legacy cells.
const LEGACY_TSV_TEMPLATE_CELL_BODIES = [
  "Side\tSite_or_overhang\tEnzyme\tNotes\nleft\t\t\t\nright\t\t\t",
  "Type\tTarget\tNotes\nsource-note\t[[ ]]\t\naccession\t\t\nreference\t@citekey / [[ ]]\t",
  "Slot\tLeft_site\tRight_site\tPart_role\tNotes",
  "Slot\tRole\tEntry_part\tOutput_part\tRequired\tNotes",
  "Name\tType\tLot_or_ID\tAmount\tLocation\tSource_note",
  "Record\tType\tStatus\tOwner\tNext_action",
  "Input\tType\tRequired\tDefault\tNotes",
  "Role\tTarget\tNotes\nmethod-source\t[[ ]]\t\nsequence-source\t[[ ]]\t\ndesign-rationale\t[[ ]]\t",
  "Name\tSequence\tPurpose\tModification\tStatus\tSource_note",
].map(legacyPlainTemplateBody);

function legacyPlainTemplateBody(body: string): string {
  return body.replace(/\[\[\s*\]\]/g, "").split("\n")
    .filter((line) => !/Notebook Home (?:discoverability|row) checked|confirm it appears in Notebook Home/.test(line))
    .map((line) => line.replace(/:\s+\/\s+(@citekey)/, ": $1").trimEnd())
    .join("\n")
    .trim();
}

function unchangedStockCellBodies(): ReadonlySet<string> {
  if (stockCellBodies) return stockCellBodies;
  const bodies = new Set<string>();
  for (const line of stockNotebookPlaceholderLines()) {
    if (/^[A-Z][^\n]*[.!?]$/.test(line) && !line.includes(":")) bodies.add(line);
  }
  for (const option of getNotebookTemplateOptions()) {
    const note = buildNotebookTemplateNote({ template: option.id, title: option.defaultTitle, createdAt: "2026-01-01T00:00:00.000Z" });
    for (const cell of parseMolBioNotebookMarkdown(note.markdown).cells) {
      // The Results table postdates envelope notes. A matching table in one is user content.
      if (option.id === "experiment-record" && cell.title === "Results") continue;
      bodies.add(cell.body.trim());
    }
  }
  for (const body of LEGACY_TSV_TEMPLATE_CELL_BODIES) bodies.add(body);
  stockCellBodies = bodies;
  return bodies;
}

export interface NotebookConversionCandidate {
  file: TFile;
  before: string;
  after?: string;
  error?: string;
}

export function convertNotebookEnvelopeMarkdown(markdown: string, fileName: string): string {
  if (!ENVELOPE_HEADER.test(markdown)) return markdown;
  const document = parseMolBioNotebookMarkdown(markdown);
  const stockBodies = unchangedStockCellBodies();
  const converted = {
    ...document,
    cells: document.cells.map((cell) => ({
      ...cell,
      body: stockBodies.has(cell.body.trim()) ? "" : cell.body,
    })),
  };
  let plain = buildPlainMolBioNotebookMarkdown(converted, OMITTED_FRONTMATTER);
  const frontmatter = serializeFrontmatterEntries(document.frontmatter.filter((entry) => !OMITTED_FRONTMATTER.includes(entry.key)));
  plain = plain.replace(/^---\n[\s\S]*?\n---\n/, `---\n${frontmatter.trimEnd()}\n---\n`);
  const summary = document.summary.trim();
  if (summary && !isStockNotebookDescription(summary)) {
    plain = plain.replace(/^(---\n[\s\S]*?\n---\n\n)/, `$1${summary}\n\n`);
  }
  if (document.title !== fileName && document.title !== "MolBio notebook") {
    plain = plain.replace(/^(---\n[\s\S]*?\n---\n\n)/, `$1# ${document.title}\n\n`);
  }
  return plain;
}

export async function previewNotebookPlainMigration(app: App): Promise<NotebookConversionCandidate[]> {
  const candidates: NotebookConversionCandidate[] = [];
  for (const file of app.vault.getMarkdownFiles()) {
    const before = await app.vault.read(file);
    if (!ENVELOPE_HEADER.test(before)) continue;
    try {
      candidates.push({ file, before, after: convertNotebookEnvelopeMarkdown(before, file.basename) });
    } catch (error) {
      candidates.push({ file, before, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return candidates.sort((a, b) => a.file.path.localeCompare(b.file.path));
}

export async function convertNotebookCandidates(app: App, candidates: readonly NotebookConversionCandidate[]): Promise<{ converted: number; skipped: string[] }> {
  let converted = 0;
  const skipped: string[] = [];
  for (const candidate of candidates) {
    if (candidate.error) { skipped.push(`${candidate.file.path}: ${candidate.error}`); continue; }
    try {
      let changed = false;
      await app.vault.process(candidate.file, (current) => {
        const next = convertNotebookEnvelopeMarkdown(current, candidate.file.basename);
        changed = next !== current;
        return next;
      });
      if (changed) converted++;
    } catch (error) {
      skipped.push(`${candidate.file.path}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return { converted, skipped };
}

export class NotebookPlainMigrationModal extends Modal {
  private busy = false;

  constructor(app: App, private readonly candidates: NotebookConversionCandidate[]) {
    super(app);
    this.containerEl?.classList?.add("molbio-dialog-layer");
  }

  onOpen(): void {
    this.setTitle("Convert notebook entries");
    const { contentEl } = this;
    contentEl.empty();
    const ready = this.candidates.filter((candidate) => candidate.after !== undefined);
    contentEl.createEl("p", { text: `${this.candidates.length} entries use wrapped notebook cells; ${ready.length} can be converted to plain Markdown.` });
    const paths = contentEl.createEl("ul");
    for (const candidate of this.candidates) {
      paths.createEl("li", { text: candidate.error ? `${candidate.file.path} — skipped: ${candidate.error}` : candidate.file.path });
    }
    const first = this.candidates[0];
    if (first) {
      contentEl.createEl("p", { text: `Sample: ${first.file.path}` });
      const sample = contentEl.createEl("pre");
      sample.setText(`Before:\n${first.before.slice(0, 800)}\n\nAfter:\n${(first.after ?? first.error ?? "").slice(0, 800)}`);
    }
    new Setting(contentEl)
      .addButton((button) => button.setButtonText("Cancel").onClick(() => this.close()))
      .addButton((button) => button.setButtonText("Convert").setCta().setDisabled(ready.length === 0).onClick(async () => {
        if (this.busy) return;
        this.busy = true;
        button.setDisabled(true);
        const result = await convertNotebookCandidates(this.app, this.candidates);
        contentEl.empty();
        contentEl.createEl("p", { text: `Converted ${result.converted} entries; skipped ${result.skipped.length}.` });
        if (result.skipped.length > 0) {
          const list = contentEl.createEl("ul");
          for (const path of result.skipped) list.createEl("li", { text: path });
        }
        notify.ok(`Converted ${result.converted} entries; skipped ${result.skipped.length}`);
        new Setting(contentEl).addButton((close) => close.setButtonText("Close").onClick(() => this.close()));
      }));
  }
}

export async function openNotebookPlainMigration(app: App): Promise<void> {
  const candidates = await previewNotebookPlainMigration(app);
  if (candidates.length === 0) { notify.ok("No notebook entries need conversion"); return; }
  new NotebookPlainMigrationModal(app, candidates).open();
}
