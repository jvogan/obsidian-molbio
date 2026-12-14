import { App, Modal, Setting, TFile, TFolder, normalizePath } from "obsidian";
import { parseDocument, stringify } from "./plasmid/yaml-browser";
import {
  buildEditableNotebookTemplate,
  buildNotebookTemplateNote,
  getNotebookTemplateOptions,
  type NotebookTemplateBuildResult,
  type NotebookTemplateId,
} from "./notebook-templates";
import { notify } from "./util/notify";

export interface NotebookUserTemplate {
  id: string;
  path: string;
  label: string;
  description: string;
  body: string;
  frontmatter: Record<string, unknown>;
  baseTemplate: NotebookTemplateId;
}

export interface NotebookUserTemplateLoadResult {
  templates: NotebookUserTemplate[];
  warnings: string[];
}

function splitFrontmatter(source: string): { frontmatter: Record<string, unknown>; body: string } {
  const match = source.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) throw new Error("add YAML frontmatter between --- lines");
  const document = parseDocument(match[1], { uniqueKeys: true });
  if (document.errors.length > 0) throw new Error(`invalid YAML: ${document.errors[0].message}`);
  const frontmatter = document.toJS({ maxAliasCount: 50 });
  if (!frontmatter || typeof frontmatter !== "object" || Array.isArray(frontmatter)) {
    throw new Error("frontmatter must be a YAML map");
  }
  return { frontmatter: frontmatter as Record<string, unknown>, body: source.slice(match[0].length) };
}

/** Validate one note independently so a bad template cannot hide its siblings. */
export function parseNotebookUserTemplate(path: string, source: string): NotebookUserTemplate {
  const { frontmatter, body } = splitFrontmatter(source);
  const kind = frontmatter["molbio-kind"];
  const researchKind = frontmatter["molbio-research-kind"];
  if (typeof kind !== "string" || !kind.trim()) throw new Error("molbio-kind must be a nonempty string");
  if (typeof researchKind !== "string" || !researchKind.trim()) throw new Error("molbio-research-kind must be a nonempty string");
  for (const key of ["molbio-template-label", "molbio-template-description"]) {
    if (frontmatter[key] !== undefined && typeof frontmatter[key] !== "string") {
      throw new Error(`${key} must be a string`);
    }
  }
  const fileName = path.slice(path.lastIndexOf("/") + 1).replace(/\.md$/i, "");
  const matchingOptions = getNotebookTemplateOptions().filter((option) => {
    const fm = splitFrontmatter(buildEditableNotebookTemplate(option.id)).frontmatter;
    return fm["molbio-kind"] === kind && fm["molbio-research-kind"] === researchKind;
  });
  const baseTemplate = (matchingOptions.find((option) => option.id === fileName) ?? matchingOptions[0])?.id ?? "general";
  return {
    id: `user:${path}`,
    path,
    label: (frontmatter["molbio-template-label"] as string | undefined)?.trim() || fileName,
    description: (frontmatter["molbio-template-description"] as string | undefined)?.trim() || `Editable template: ${path}`,
    body,
    frontmatter,
    baseTemplate,
  };
}

export async function loadNotebookUserTemplates(app: App, folderPath: string): Promise<NotebookUserTemplateLoadResult> {
  const templates: NotebookUserTemplate[] = [];
  const warnings: string[] = [];
  if (!folderPath.trim()) return { templates, warnings };
  const folder = app.vault.getAbstractFileByPath(normalizePath(folderPath.trim()));
  if (!(folder instanceof TFolder)) {
    warnings.push(`${folderPath}: template folder does not exist`);
    return { templates, warnings };
  }
  const files = folder.children.filter((child): child is TFile => child instanceof TFile && child.extension === "md")
    .sort((a, b) => a.path.localeCompare(b.path));
  for (const file of files) {
    try {
      // Request the cache as well as the current vault content. The content is
      // authoritative when the cache has not caught up with a recent edit.
      app.metadataCache.getFileCache(file);
      templates.push(parseNotebookUserTemplate(file.path, await app.vault.read(file)));
    } catch (error) {
      warnings.push(`${file.path}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return { templates, warnings };
}

export function substituteNotebookTemplateTokens(text: string, title: string, now: Date): string {
  const date = [now.getFullYear(), String(now.getMonth() + 1).padStart(2, "0"), String(now.getDate()).padStart(2, "0")].join("-");
  const time = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
  return text.replace(/\{\{(title|date|time)\}\}/g, (_match, key: string) => ({ title, date, time })[key as "title" | "date" | "time"]);
}

function substituteFrontmatterValue(value: unknown, title: string, now: Date): unknown {
  if (typeof value === "string") return substituteNotebookTemplateTokens(value, title, now);
  if (Array.isArray(value)) return value.map((item) => substituteFrontmatterValue(item, title, now));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, substituteFrontmatterValue(item, title, now)]));
  }
  return value;
}

export function buildNotebookUserTemplateNote(
  template: NotebookUserTemplate,
  title: string,
  now = new Date(),
  molbioId?: string,
  project?: string,
): NotebookTemplateBuildResult {
  const base = buildNotebookTemplateNote({ template: template.baseTemplate, title, createdAt: now.toISOString(), molbioId });
  const built = splitFrontmatter(base.markdown);
  const frontmatter: Record<string, unknown> = { ...built.frontmatter };
  const protectedKeys = new Set(["molbio_id", "molbio-id", "created", "created_at", "molbio-review-status", "molbio-kind", "molbio-research-kind", "molbio-notebook-schema", "molbio-template", "molbio-template-label", "molbio-template-description"]);
  for (const [key, value] of Object.entries(template.frontmatter)) {
    if (!protectedKeys.has(key)) frontmatter[key] = substituteFrontmatterValue(value, base.title, now);
  }
  frontmatter["molbio-kind"] = template.frontmatter["molbio-kind"];
  frontmatter["molbio-research-kind"] = template.frontmatter["molbio-research-kind"];
  if (project !== undefined) frontmatter.project = project;
  const body = substituteNotebookTemplateTokens(template.body, base.title, now).trim();
  return { ...base, markdown: `---\n${stringify(frontmatter).trimEnd()}\n---\n\n${body}\n` };
}

async function ensureTemplateFolder(app: App, path: string): Promise<TFolder> {
  const parts = normalizePath(path).split("/").filter(Boolean);
  let parent = "";
  for (const part of parts) {
    parent = parent ? `${parent}/${part}` : part;
    const existing = app.vault.getAbstractFileByPath(parent);
    if (existing && !(existing instanceof TFolder)) throw new Error(`${parent} is a file`);
    if (!existing) await app.vault.createFolder(parent);
  }
  const folder = app.vault.getAbstractFileByPath(parent);
  if (!(folder instanceof TFolder)) throw new Error(`Could not create ${path}`);
  return folder;
}

export async function createEditableNotebookTemplates(app: App, path: string): Promise<{ created: number; existing: number }> {
  const folder = await ensureTemplateFolder(app, path);
  let created = 0;
  let existing = 0;
  for (const option of getNotebookTemplateOptions()) {
    const filePath = `${folder.path}/${option.id}.md`;
    if (app.vault.getAbstractFileByPath(filePath)) { existing++; continue; }
    try {
      await app.vault.create(filePath, buildEditableNotebookTemplate(option.id));
      created++;
    } catch (error) {
      if (app.vault.getAbstractFileByPath(filePath)) { existing++; continue; }
      throw error;
    }
  }
  const explorer = app.workspace.getLeavesOfType("file-explorer")[0];
  const view = explorer?.view as unknown as { revealInFolder?: (folder: TFolder) => Promise<void> | void } | undefined;
  if (view?.revealInFolder) await view.revealInFolder(folder);
  return { created, existing };
}

export class CreateEditableNotebookTemplatesModal extends Modal {
  constructor(app: App, private readonly currentFolder: string, private readonly saveFolder: (path: string) => Promise<void>) {
    super(app);
    this.containerEl?.classList?.add("molbio-dialog-layer");
  }

  onOpen(): void {
    this.setTitle("Create editable templates");
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("molbio-create-templates-modal");
    contentEl.createEl("p", { text: "Create Markdown templates you can edit in your vault. Existing files are kept." });
    let folder = this.currentFolder || "MolBio Templates";
    new Setting(contentEl).setName("Template folder").addText((text) => text.setValue(folder).onChange((value) => { folder = value.trim(); }));
    new Setting(contentEl)
      .addButton((button) => button.setButtonText("Cancel").onClick(() => this.close()))
      .addButton((button) => button.setButtonText("Create templates").setCta().onClick(async () => {
        if (!folder) { notify.warn("Enter a template folder."); return; }
        button.setDisabled(true);
        try {
          const result = await createEditableNotebookTemplates(this.app, folder);
          await this.saveFolder(folder);
          this.close();
          notify.ok(`Created ${result.created} templates; kept ${result.existing} existing files`);
        } catch (error) {
          notify.error("Create editable templates", error);
          button.setDisabled(false);
        }
      }));
  }
}
