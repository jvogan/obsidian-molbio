import { MOLBIO_PRIMARY_ID_FIELD } from "../../addons/gbrain/src/molbio-identity.mjs";
import { constants, openAsBlob, promises as fs } from "fs";
import { App, MarkdownView, TFile, TFolder, normalizePath } from "obsidian";
import {
  buildNotebookTemplateNote,
  getNotebookTemplateOptions,
  type NotebookTemplateId,
  type NotebookTemplateOption,
} from "../notebook-templates";
import { getMolBioPlugin } from "../plugin-id";
import {
  buildNotebookUserTemplateNote,
  loadNotebookUserTemplates,
  type NotebookUserTemplate,
} from "../notebook-user-templates";
import { localFilePath } from "../util/local-file-path";
import { EntryUploads, preserveEntryOverwritePrivacy, reservedEntryUploadWarning, withUploadedArtifacts } from "./notebook-entry-uploads";
import { createActionButton } from "./ui-utils";
import { afterFirstPaint, confirmDialog, withBusyButton, writeVaultTextWithCollisionPrompt, writeVaultTextWithCollisionPromptBuilt } from "./modal-utils";
import { MolBioModal } from "./molbio-modal";
import { anchorModalTop } from "./modal-layout-stability";
import { openMolBioNote } from "./molbio-note-navigation";
import {
  EntryLinkSuggest,
  entryLinkMarkdown,
  entryAttachmentFormat,
  ensurePrimerLinkTargets,
  insertEntryFigures,
  insertEntryLinks,
  loadFigureCandidates,
  loadAttachmentLinkCandidates,
  loadMaterialLinkCandidates,
  loadPlasmidLinkCandidates,
  loadPrimerLinkCandidates,
  loadProjectLinkCandidates,
  revalidateAttachmentCandidate,
  EntryProjectPropertiesError,
  PrimerLinkRollbackError,
  addToExistingEntry,
  entryHasProject,
  entryLinkedPlasmids,
  entryPropertyTargets,
  entryScope,
  entryProjectPropertyLink,
  isLinkableProject,
  isNotebookEntryFrontmatter,
  isProjectEntryFrontmatter,
  isProjectFrontmatter,
  withEntryProject,
  type EntryLinkCandidate,
  type EntryLinkKind,
} from "./notebook-entry-links";
import { resolveNotebookEntryPlasmidPrefill } from "./notebook-entry-plasmid-prefill";
import { isRepairStubFrontmatter } from "../notebook-repair-policy";
import { parseSourceFrontmatter } from "../util/source-frontmatter";
import { notify } from "../util/notify";
import { openEditorsDiffer } from "../util/open-note-editor";
import { createMolBioId } from "../plasmid/identity";
import { readStoredCloningNoteMetadata, writeCloningNoteMetadata } from "../cloning-note-metadata";

/** Plugin settings the New entry dialog reads and writes. */
interface NotebookEntryPluginHost {
  settings?: { notebookFolder?: string; notebookLastTemplate?: string; notebookTemplatesFolder?: string };
  saveSettings?: () => Promise<void>;
}

/**
 * Folder a new entry is written to. A configured "Notebook folder" wins; a
 * blank setting follows Obsidian's "Default location for new notes" relative
 * to the active file. Returns "" for the vault root.
 */
export function resolveNotebookEntryFolder(app: App, configured: string | undefined): string {
  const trimmed = (configured ?? "").trim();
  if (trimmed.length > 0) {
    const normalized = normalizePath(trimmed);
    return normalized === "/" ? "" : normalized;
  }
  const activePath = app.workspace.getActiveFile()?.path ?? "";
  const parent = app.fileManager.getNewFileParent(activePath);
  return !parent || parent.path === "/" ? "" : parent.path;
}

/** Destination path: the template's file name inside the resolved folder. */
export function notebookEntryPath(folder: string, suggestedPath: string): string {
  const fileName = suggestedPath.slice(suggestedPath.lastIndexOf("/") + 1);
  return folder ? `${folder}/${fileName}` : fileName;
}

/** Keep only the classification and editable state in a new entry's Properties. */
export function normalizeCreatedEntryKind(markdown: string): string {
  const match = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match) return markdown;
  const lines = match[1].split(/\r?\n/);
  const value = (key: string) => lines.find((line) => line.startsWith(`${key}:`))?.slice(key.length + 1).trim().replace(/^["']|["']$/g, "");
  const researchKind = value("molbio-research-kind");
  const currentKind = value("molbio-kind");
  const researchEntry = researchKind && researchKind !== "notebook"
    && (currentKind === "other" || currentKind === researchKind);
  const cleaned = lines.filter((line) => !/^(?:molbio_id|molbio-review-status):/.test(line)
    && !(researchEntry && line.startsWith("molbio-kind:"))
    && !(researchKind === "notebook" && line.startsWith("molbio-research-kind:")));
  const status = cleaned.findIndex((line) => line.startsWith("status:"));
  if (status < 0) cleaned.push("status: draft");
  else if (!cleaned[status].slice("status:".length).trim()) cleaned[status] = "status: draft";
  return markdown.replace(match[1], () => cleaned.join(match[0].includes("\r\n") ? "\r\n" : "\n"));
}

/** Give a committed entry one source-backed ID without adding a Property. */
export function withCreatedEntryId(markdown: string, id: string): string {
  const cleaned = normalizeCreatedEntryKind(markdown);
  return writeCloningNoteMetadata(cleaned, { ...readStoredCloningNoteMetadata(cleaned), [MOLBIO_PRIMARY_ID_FIELD]: id });
}

const FENCE_RE = /^\s*(```|~~~)/;
const STALE_FIGURE = "Figure changed. Pick the figure again.";
const UNSUPPORTED_ENTRY_LINE_ENDINGS = "Could not add the project safely. This note has unsupported line endings.";
const UNSUPPORTED_ADD_LINE_ENDINGS = "Could not add to this entry safely. This note has unsupported line endings.";

function bodyStartLine(lines: readonly string[]): number {
  if (lines[0]?.trim() !== "---") return 0;
  const close = lines.findIndex((line, idx) => idx > 0 && line.trim() === "---");
  return close > 0 ? close + 1 : 0;
}

/** "## " section headings outside frontmatter and fenced code, in note order. */
export function notebookSectionHeadings(markdown: string): string[] {
  const lines = markdown.split("\n");
  const headings: string[] = [];
  let inFence = false;
  for (let i = bodyStartLine(lines); i < lines.length; i++) {
    const line = lines[i];
    if (FENCE_RE.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (!inFence && line.startsWith("## ")) {
      const text = line.slice(3).trim();
      if (text) headings.push(text);
    }
  }
  return headings;
}

/**
 * Editor position for a freshly created entry: the end of the first "## "
 * section's body, or the line right after that heading when the body is
 * empty. Falls back to the end of the note when there is no such heading.
 */
export function notebookEntryCursor(markdown: string): { line: number; ch: number } {
  const lines = markdown.split("\n");
  const lastLine = Math.max(0, lines.length - 1);
  const endOfNote = { line: lastLine, ch: lines[lastLine]?.length ?? 0 };
  let inFence = false;
  let heading = -1;
  for (let i = bodyStartLine(lines); i < lines.length; i++) {
    if (FENCE_RE.test(lines[i])) {
      inFence = !inFence;
      continue;
    }
    if (!inFence && lines[i].startsWith("## ")) {
      heading = i;
      break;
    }
  }
  if (heading < 0 || heading + 1 >= lines.length) return endOfNote;
  let bodyEnd = heading + 1;
  inFence = false;
  for (let i = heading + 1; i < lines.length; i++) {
    const line = lines[i];
    if (FENCE_RE.test(line)) inFence = !inFence;
    else if (!inFence && /^#{1,6}\s/.test(line)) break;
    if (line.trim().length > 0) bodyEnd = i;
  }
  return { line: bodyEnd, ch: lines[bodyEnd].length };
}

export function pickInitialTemplate(
  options: readonly (NotebookTemplateOption | NotebookUserTemplate)[],
  requested: NotebookTemplateId | undefined,
  lastUsed: string | undefined,
  fromProject = false,
): string {
  const preferred = requested ?? lastUsed;
  const preferredOption = options.find((option) => option.id === preferred);
  const selected = preferredOption && "baseTemplate" in preferredOption ? preferredOption
    : options.find((option) => "baseTemplate" in option && option.baseTemplate === preferred) ?? preferredOption;
  if (selected) {
    if (!requested && fromProject) {
      const { markdown } = "baseTemplate" in selected ? buildNotebookUserTemplateNote(selected, "Entry")
        : buildNotebookTemplateNote({ template: selected.id });
      const { frontmatter } = parseSourceFrontmatter(normalizeCreatedEntryKind(markdown));
      if (!isProjectEntryFrontmatter(frontmatter)) return "general";
    }
    return selected.id;
  }
  if (fromProject) return "general";
  return options[0]?.id ?? "general";
}

const MAX_PREVIEW_SECTIONS = 6;

export function notebookTemplateChoices(users: readonly NotebookUserTemplate[]) {
  return [...users, ...getNotebookTemplateOptions()];
}

function renderTemplateChoices(select: HTMLSelectElement, users: readonly NotebookUserTemplate[]): void {
  select.empty();
  if (users.length > 0) {
    const own = select.createEl("optgroup", { attr: { label: "Your templates" } });
    for (const option of users) own.createEl("option", { value: option.id, text: option.label });
  }
  const builtIn = select.createEl("optgroup", { attr: { label: "Built-in" } });
  for (const option of getNotebookTemplateOptions()) builtIn.createEl("option", { value: option.id, text: option.label });
}

type EntryItemCreator = (onSaved: (candidate: EntryLinkCandidate) => void, isCurrent: () => boolean) => Promise<void>;
type DraftFile = { name: string; path?: string };
type DraftPick = [field: EntryLinkKind, kind: EntryLinkKind, path: string, name: string, heading?: string];
type EntryDraft = { inputs: Record<string, string>; template: string; picks: DraftPick[]; files: DraftFile[] };
const MAX_DEVICE_FILE_SIZE = 64 * 1024 * 1024;

export interface NotebookEntryModalOptions {
  /** Prefill Project with this project note. */
  project?: TFile;
  /** The note this action came from, or null for a launcher without a note. */
  context?: TFile | null;
  /** Plasmids open in Workbench panes: Linked plasmid falls back to the first when the context names none. */
  plasmidCandidates?: readonly (TFile | null | undefined)[];
  /** Add the picked items to this existing entry instead of creating one. */
  addTo?: TFile;
  /** The entry's text when the dialog opened; a different text at write time is refused. */
  baseline?: string;
  /** "Start with a sequence": close and start a sequence that links back to the entry. */
  newSequence?: () => void;
  /** Open a creator and pass its saved item back to the picker. */
  newPrimer?: EntryItemCreator;
  newStock?: EntryItemCreator;
  /** Focus this link field when the dialog opens instead of the first field. */
  focusField?: EntryLinkKind;
}

/** New entry from a Notebook row: a project row prefills the entry's Project. */
export function newEntryOptionsForRow(app: App, row: { kind: string; path: string }): NotebookEntryModalOptions {
  const file = row.kind === "project" ? app.vault.getAbstractFileByPath(row.path) : null;
  return file instanceof TFile ? { project: file } : { context: null };
}

/** "Add to project" on a project note, "Add to entry" on any other entry. */
export function addToEntryLabel(app: App, file: TFile): string {
  return isProjectFrontmatter(app.metadataCache.getFileCache(file)?.frontmatter) ? "Add to project" : "Add to entry";
}

export class NotebookEntryModal extends MolBioModal {
  private template = "general";
  private templateChosenByUser = false;
  private userTemplates: NotebookUserTemplate[] = [];
  private readonly requestedTemplate: NotebookTemplateId | undefined;
  private folder = "";
  private titleInput!: HTMLInputElement;
  private titleErrorEl: HTMLElement | null = null;
  private previewEl: HTMLElement | null = null;
  private templateSummaryEl!: HTMLElement;
  private createBtn: HTMLButtonElement | null = null;
  private cancelBtn!: HTMLButtonElement;
  /** Cancel and the primary, docked in the frame below the scrolling body. */
  private footerEl: HTMLElement | null = null;
  private links: Partial<Record<EntryLinkKind, EntryLinkCandidate>> = {};
  private readonly primers: EntryLinkCandidate[] = [];
  private readonly materials: EntryLinkCandidate[] = [];
  private readonly figures: EntryLinkCandidate[] = [];
  private readonly attachments: EntryLinkCandidate[] = [];
  private readonly deviceFiles: File[] = [];
  private removeDevicePasteListener?: () => void;
  private readonly pickSnapshots = new WeakMap<EntryLinkCandidate, { path: string; mtime?: number; size?: number }>();
  /** The keystroke that picked a suggestion; it must not also create the entry. */
  private lastPickEvent: Event | null = null;
  private readonly suggests: EntryLinkSuggest[] = [];
  private figureChoices?: Promise<EntryLinkCandidate[]>;
  private attachmentChoices?: EntryLinkCandidate[];
  private pendingAction = false;
  private pendingSave: Promise<boolean> | null = null;
  private discardPending = false;
  private openingDraft: EntryDraft | null = null;
  private draftTimer?: ReturnType<typeof setTimeout>;
  private restoringFiles = false;
  private missingDraftFiles?: DraftFile[];
  private lastFormFocus: HTMLElement | null = null;
  private readonly addToPath?: string;
  private readonly draftKey: string;
  private plasmidEdited = false;
  private projectInput: HTMLInputElement | null = null;
  private projectErrorEl: HTMLElement | null = null;
  private projectTyped = false;
  private launchProject: TFile | undefined;
  /** Add to entry: each picker's label and remover, for the Adds list. */
  private readonly pickFields = new Map<EntryLinkKind, {
    label: string;
    count?: HTMLElement;
    picks: () => readonly EntryLinkCandidate[];
    pick: (pick: EntryLinkCandidate) => void;
    remove: (pick: EntryLinkCandidate) => void;
  }>();
  private addsShown = new Set<object>();
  private addsScrollTop = 0;

  /**
   * `initialTemplate` preselects a template for the record-specific commands.
   * Without it the dialog reopens on the template the user last created with.
   * `options.project` prefills Project (a project's own "New Notebook Entry").
   * `options.addTo` makes this "Add to entry": the same pickers, written into
   * that existing note instead of a new one.
   */
  constructor(
    app: App,
    initialTemplate?: NotebookTemplateId,
    private readonly initialPlasmid?: TFile,
    private readonly entryOptions: NotebookEntryModalOptions = {},
  ) {
    super(app, { title: entryOptions.addTo ? addToEntryLabel(app, entryOptions.addTo) : "New notebook entry" });
    this.requestedTemplate = initialTemplate;
    this.addToPath = entryOptions.addTo?.path;
    this.draftKey = `molbio:entry-draft:${this.addToPath ?? ""}`;
  }

  open(): void {
    super.open();
    // Obsidian focuses the first form control while opening the modal. An
    // explicit entry action can select its own field before control returns to the user.
    if (this.entryOptions.focusField) {
      this.contentEl.querySelector<HTMLInputElement>(`#molbio-notebook-entry-${this.entryOptions.focusField}`)?.focus({ preventScroll: true });
    }
  }

  onOpen(): void {
    super.onOpen();
    this.discardPending = false;
    this.lastFormFocus = null;
    this.restoringFiles = false;
    this.missingDraftFiles = undefined;
    this.openingDraft = null;
    const { contentEl } = this;
    this.footerEl?.remove();
    this.footerEl = null;
    contentEl.empty();
    contentEl.addClass("molbio-notebook-entry-modal");

    const plugin = this.pluginHost();
    const options = getNotebookTemplateOptions();
    const target = this.entryOptions.addTo;
    const newPrimer = target ? this.entryOptions.newPrimer : undefined;
    const newStock = target ? this.entryOptions.newStock : undefined;
    const context = target ? null : this.entryOptions.project ?? (this.entryOptions.context === undefined
      ? this.app.workspace?.getActiveViewOfType?.(MarkdownView)?.file : this.entryOptions.context);
    const cache = context ? this.app.metadataCache.getFileCache(context) : null;
    const fm = cache?.frontmatter;
    const isRecord = !!context && (isNotebookEntryFrontmatter(fm) || isProjectFrontmatter(fm))
      && !fm?.["molbio-template-label"] && !isRepairStubFrontmatter(fm);
    const inScope = isRecord ? entryScope(this.app) : null;
    const record = context && inScope?.(context.path) ? context : null;
    const projects = record && !isProjectFrontmatter(fm) ? entryPropertyTargets(this.app, record, cache, "project").filter((file) =>
      inScope?.(file.path) && isLinkableProject(this.app.metadataCache.getFileCache(file)?.frontmatter)) : [];
    const project = target ? undefined : this.entryOptions.project ?? (record && isProjectFrontmatter(fm) ? record : projects.length === 1 ? projects[0] : undefined);
    this.launchProject = project;
    this.template = pickInitialTemplate(options, this.requestedTemplate, plugin?.settings?.notebookLastTemplate, !!project);
    this.folder = resolveNotebookEntryFolder(this.app, plugin?.settings?.notebookFolder);

    // A new entry or project opens with no lede (the fields and button say what to do); adding to an entry keeps its line.
    if (target) contentEl.createEl("p", { cls: "molbio-notebook-entry-lede", text: `Link constructs, primers, stocks or figures to ${target.basename}. Each goes into its section of the note.` });

    const form = contentEl.createDiv({ cls: "molbio-notebook-entry-form" });
    form.addEventListener("focusin", (event) => {
      const ElementType = form.ownerDocument.defaultView?.HTMLElement;
      if (ElementType && event.target instanceof ElementType) this.lastFormFocus = event.target;
    });
    let templateSelectEl: HTMLSelectElement | null = null;
    this.templateChosenByUser = false;

    if (!target) {
      // Title comes first in the DOM: Obsidian focuses the first form control
      // when a modal opens, and the shared initial-focus guard treats that as a
      // user choice. Building Title first makes both land on the same field.
      const titleField = form.createDiv({ cls: "molbio-notebook-entry-field is-wide" });
      const titleInputId = "molbio-notebook-entry-title";
      const titleErrorId = "molbio-notebook-entry-title-error";
      titleField.createEl("label", {
        attr: { for: titleInputId },
        text: "Title",
      });
      this.titleInput = titleField.createEl("input", {
        attr: {
          id: titleInputId,
          type: "text",
          name: "molbio-notebook-entry-title",
          autocomplete: "off",
          "aria-required": "true",
          "aria-invalid": "false",
        },
      }) as HTMLInputElement;
      this.titleErrorEl = titleField.createDiv({
        cls: "molbio-notebook-entry-title-error",
        attr: { id: titleErrorId, role: "alert" },
      });
      this.titleErrorEl.hidden = true;
      this.titleInput.addEventListener("input", () => {
        if (this.titleInput.value.trim().length > 0) this.setTitleError(null);
        this.renderPreview();
      });
      this.titleInput.addEventListener("keydown", (event) => this.submitOnEnter(event));

      const templateField = form.createDiv({ cls: "molbio-notebook-entry-field is-wide" });
      const templateInputId = "molbio-notebook-entry-template";
      const templateSummaryId = "molbio-notebook-entry-template-summary";
      templateField.createEl("label", {
        attr: { for: templateInputId },
        text: "Template",
      });
      const templateSelect = templateField.createEl("select", {
        attr: {
          id: templateInputId,
          name: "molbio-notebook-template",
          "aria-describedby": templateSummaryId,
        },
      }) as HTMLSelectElement;
      templateSelectEl = templateSelect;
      renderTemplateChoices(templateSelect, []);
      this.templateSummaryEl = templateField.createDiv({
        cls: "molbio-notebook-entry-template-summary",
        attr: { id: templateSummaryId },
      });
      templateSelect.value = this.template;
      templateSelect.addEventListener("change", () => {
        if (this.pendingSave) return;
        this.templateChosenByUser = true;
        this.template = templateSelect.value;
        this.renderTemplateSummary();
        this.renderPreview();
      });
    }

    // An entry belongs to one project. Add to entry offers the field only
    // while the note has none; Properties changes a recorded one.
    const targetFrontmatter = target ? this.app.metadataCache.getFileCache(target)?.frontmatter : undefined;
    const targetHasProject = this.entryOptions.baseline !== undefined ? entryHasProject(this.entryOptions.baseline) : !!targetFrontmatter?.project;
    if (!target || (!targetHasProject && !isProjectFrontmatter(targetFrontmatter))) {
      this.createLinkField(form, "project", "Project", "Search projects", async () => loadProjectLinkCandidates(this.app));
      form.querySelector("#molbio-notebook-entry-project")?.parentElement?.addClass("is-wide");
      if (project) {
        this.links.project = { kind: "project", file: project, name: project.basename, detail: project.path };
        const input = form.querySelector<HTMLInputElement>("#molbio-notebook-entry-project");
        if (input) input.value = project.basename;
      }
    }

    let plasmids: Promise<EntryLinkCandidate[]> | null = null;
    this.createLinkField(form, "plasmid", "Linked plasmid", "Search plasmids", () => {
      plasmids ??= loadPlasmidLinkCandidates(this.app).catch(() => []);
      return plasmids;
    });
    if (this.initialPlasmid && !target) {
      const file = this.initialPlasmid;
      const candidate: EntryLinkCandidate = {
        kind: "plasmid", file, name: file.basename, detail: file.path,
      };
      this.links.plasmid = candidate;
      const input = form.querySelector<HTMLInputElement>("#molbio-notebook-entry-plasmid");
      if (input) input.value = candidate.name;
    }
    let primers: EntryLinkCandidate[] | null = null;
    let materials: EntryLinkCandidate[] | null = null;
    const pickPrimer = this.createLinkField(form, "primer", "Linked primers", "Add primers",
      async () => primers ??= loadPrimerLinkCandidates(this.app),
      newPrimer ? "Use New primer…" : undefined);
    const pickMaterial = this.createLinkField(form, "material", "Linked materials", "Add stocks or primers",
      async () => materials ??= loadMaterialLinkCandidates(this.app),
      newStock ? "Use New stock…" : newPrimer ? "Use New primer…" : undefined);
    this.figureChoices = undefined;
    this.createLinkField(form, "figure", "Figures", "Add a map, gel or alignment", () =>
      this.figureChoices ??= loadFigureCandidates(this.app).catch(() => []));
    this.attachmentChoices = undefined;
    this.createLinkField(form, "trace", "Traces & files", "Add traces, CSVs or files", async () =>
      this.attachmentChoices ??= loadAttachmentLinkCandidates(this.app, target?.path));
    const traceField = form.querySelector<HTMLElement>("#molbio-notebook-entry-trace")!.parentElement!;
    traceField.addClass("is-wide");
    const renderFiles = this.addDeviceFilePicker(traceField);

    this.previewEl = contentEl.createDiv({ cls: "molbio-notebook-entry-preview" });
    if (target) this.previewEl.addClass("molbio-notebook-entry-preview--add");

    const footer = contentEl.createDiv({ cls: "molbio-notebook-footer molbio-notebook-entry-footer" });
    // Dismiss anchors the left; the primary commit (Create entry) sits to its
    // right per the macOS footer convention — so Cancel is created
    // first, the mod-cta second.
    const newSequence = target ? this.entryOptions.newSequence : undefined;
    // The group's name is spoken, not shown, so the footer is two rows: these buttons, then Cancel and
    // the primary (a visible heading made it three, 116px at 1280×500).
    const start = newSequence || newPrimer || newStock
      ? footer.createDiv({ cls: "molbio-notebook-footer-creators", attr: { role: "group", "aria-label": "Or make something new" } })
      : null;
    if (start && newSequence) {
      // A secondary action at the footer's left end: it leaves this dialog.
      const newSequenceBtn = start.createEl("button", {
        text: "Start with a sequence",
        cls: "molbio-notebook-footer-start",
        attr: { "aria-label": `Start with a sequence linked to ${target?.basename ?? "this entry"}` },
      });
      newSequenceBtn.addEventListener("click", () => {
        if (!this.validateProjectSelection()) return;
        const project = this.links.project;
        // Picks made so far are added first, so the chooser never discards them.
        this.runAction(newSequenceBtn, "Adding…", async () => {
          if (this.hasPicks()) {
            if (!target || !await this.savePicks(target, project)) return;
          } else {
            this.closeNow();
          }
          newSequence();
        });
      });
    }
    if (start) {
      const include = (list: EntryLinkCandidate[], candidate: EntryLinkCandidate): EntryLinkCandidate[] =>
        list.some((item) => item.file.path === candidate.file.path && item.name === candidate.name) ? list : [...list, candidate];
      if (newPrimer) this.addCreatorButton(start, "New primer…", newPrimer, (candidate) => {
        primers = include(primers ?? loadPrimerLinkCandidates(this.app), candidate);
        materials = include(materials ?? loadMaterialLinkCandidates(this.app), candidate);
        pickPrimer(candidate);
      });
      if (newStock) this.addCreatorButton(start, "New stock…", newStock, (candidate) => {
        materials = include(materials ?? loadMaterialLinkCandidates(this.app), candidate);
        pickMaterial(candidate);
      });
    }
    // Title's and Project's errors show here, left of Cancel, so a message never pushes the rows down.
    footer.append(...Array.from(form.querySelectorAll(".molbio-notebook-entry-title-error, .molbio-notebook-entry-project-error")));
    this.cancelBtn = footer.createEl("button", { text: "Cancel" });
    this.cancelBtn.addEventListener("click", () => this.close());
    this.createBtn = createActionButton(footer, {
      text: "Create entry",
      cta: true,
      onClick: () => this.submit(),
    });
    if (target) this.createBtn.setText(addToEntryLabel(this.app, target));
    // The footer is a band of the dialog frame, outside the scrolling body, so Cancel and the
    // primary stay in view in a short window (at 1280×500 they scrolled away below the last field).
    this.footerEl = footer;
    this.dockFooterToFrame(footer);

    this.scope.register(["Mod"], "Enter", () => {
      this.submit();
      return false;
    });

    this.openingDraft = this.snapshotDraft();
    this.restoreDraft(templateSelectEl, renderFiles);
    form.addEventListener("input", () => this.queueDraft());
    if (!target) this.renderTemplateSummary(options);
    this.renderPreview();
    anchorModalTop(this, { reset: true });
    if (target) {
      const focusTarget = this.entryOptions.focusField
        ? form.querySelector<HTMLInputElement>(`#molbio-notebook-entry-${this.entryOptions.focusField}`)
        : null;
      this.focusInitialControl(focusTarget ?? form.querySelector<HTMLInputElement>("input"));
    } else this.focusInitialControl(this.titleInput);
    const visiblePlasmids = target ? [] : this.entryOptions.plasmidCandidates ?? [];
    if ((context || visiblePlasmids.length > 0) && !this.initialPlasmid) {
      const session = this.captureModalSession();
      const plasmid = resolveNotebookEntryPlasmidPrefill(this.app, [context]).then(async (active) => {
        if (active) return active;
        const files = record ? await entryLinkedPlasmids(this.app, record, cache) : [];
        const plasmids = (await Promise.all(files.map((file) => resolveNotebookEntryPlasmidPrefill(this.app, [file])))).filter(Boolean);
        return plasmids.length === 0 ? resolveNotebookEntryPlasmidPrefill(this.app, visiblePlasmids) : plasmids.length === 1 ? plasmids[0] : null;
      });
      void plasmid.then(async (file) => {
        if (this.pendingSave) await this.pendingSave;
        if (this.isModalSessionCurrent(session)) this.prefillPlasmidLinkIfEmpty(file);
      }).catch(() => {});
    }
    const templateFolder = plugin?.settings?.notebookTemplatesFolder ?? "";
    if (templateFolder && templateSelectEl) {
      const select = templateSelectEl;
      const session = this.captureModalSession();
      void loadNotebookUserTemplates(this.app, templateFolder).then(async (result) => {
        if (this.pendingSave) await this.pendingSave;
        if (!this.isModalSessionCurrent(session)) return;
        const currentSelection = this.template;
        this.userTemplates = result.templates;
        const merged = notebookTemplateChoices(result.templates);
        renderTemplateChoices(select, result.templates);
        this.template = this.templateChosenByUser && merged.some((option) => option.id === currentSelection)
          ? currentSelection
          : pickInitialTemplate(merged, this.requestedTemplate, plugin?.settings?.notebookLastTemplate, !!project);
        if (!this.templateChosenByUser && this.openingDraft) this.openingDraft.template = this.template;
        select.value = this.template;
        this.renderTemplateSummary(merged);
        this.renderPreview();
        for (const warning of result.warnings) notify.warn(`Notebook template ${warning}`);
      }).catch((error) => notify.error("Load notebook templates", error));
    }
  }

  private addDeviceFilePicker(field: HTMLElement): () => void {
    // Live: Upload files… and its hint share one row.
    field.addClass("molbio-entry-upload");
    const picker = field.createEl("input", { attr: { type: "file", multiple: "", "aria-label": "Choose entry attachments from device" } });
    picker.hidden = true;
    const choose = field.createEl("button", { text: "Upload files…", attr: { type: "button" } });
    choose.addEventListener("click", () => { if (!this.pendingSave) picker.click(); });
    const hint = field.createEl("small");
    const list = field.createDiv({ attr: { "aria-live": "polite" } });
    // Add to entry shows staged files in the Adds list, with its other picks, so nothing grows under the
    // field: the hint keeps one line, a problem's full text also goes to a notice (workflow dialogs carry no
    // native tooltips), and this region only speaks what changed.
    const adding = !!this.entryOptions.addTo;
    if (adding) {
      hint.addClass("molbio-notebook-entry-upload-hint");
      list.addClass("molbio-sr-only");
    }
    const setHint = (text: string) => { hint.setText(text); };
    // Live: the hint sits beside Upload files…, so it skips what the button says.
    setHint("Or drop or paste. Saving copies files to the vault.");
    const render = (added: readonly File[] = [], problems: readonly string[] = []) => {
      list.empty();
      if (adding) {
        const staged = added.length ? `Added ${added.map(file => file.name).join(", ")} to Traces & files.` : "";
        list.setText([staged, ...problems].filter(Boolean).join(" "));
      } else for (const file of this.deviceFiles) {
        // Live: each staged file is a token like Add to entry's picks, with a flat × to remove it.
        const row = list.createSpan({ cls: "molbio-notebook-entry-add-pick" });
        row.createSpan({ text: file.name });
        row.createEl("button", { cls: "clickable-icon", text: "×", attr: { type: "button", "aria-label": `Remove ${file.name}` } }).addEventListener("click", () => {
          if (this.pendingAction || this.pendingSave) return;
          this.deviceFiles.splice(this.deviceFiles.indexOf(file), 1);
          render();
        });
      }
      this.renderPreview();
    };
    const stage = (files: File[]) => {
      if (this.pendingAction || this.pendingSave || this.restoringFiles) return;
      const problems: string[] = [];
      const added: File[] = [];
      for (const file of files) {
        const reserved = reservedEntryUploadWarning(file.name);
        if (reserved) problems.push(reserved);
        else if (!entryAttachmentFormat(file.name)) problems.push(`Unsupported attachment: ${file.name}.`);
        else if (file.size > MAX_DEVICE_FILE_SIZE) problems.push(`${file.name} exceeds 64 MiB. Copy it into the vault and select it from Traces & files.`);
        else {
          const path = localFilePath(file);
          // A filename, size and timestamp cannot distinguish two source folders.
          const sameFile = this.deviceFiles.some(picked => picked === file || (!!path && localFilePath(picked) === path
            && picked.size === file.size && picked.lastModified === file.lastModified));
          if (!sameFile) {
            this.deviceFiles.push(file);
            added.push(file);
            const missing = this.missingDraftFiles?.findIndex(item => item.name === file.name) ?? -1;
            if (missing >= 0) this.missingDraftFiles?.splice(missing, 1);
          }
        }
      }
      setHint(problems.length ? problems.join(" ") : "Selected files will be copied when you save.");
      if (adding && problems.length) notify.warn(problems.join(" "));
      render(added, problems);
    };
    picker.addEventListener("change", () => {
      stage(Array.from(picker.files ?? []));
      picker.value = "";
    });
    const host = this.modalEl ?? this.contentEl;
    const pasteFiles = (event: ClipboardEvent) => {
      const data = event.clipboardData;
      if (event.defaultPrevented || this.pendingAction || this.pendingSave || !field.isConnected || !data?.files.length) return;
      // File managers can supply a file and its path as text together. Keep
      // native text paste unless the user focuses the attachment button.
      if (event.target !== choose && data.types.some(type => type !== "Files")) return;
      event.preventDefault();
      event.stopPropagation();
      stage(Array.from(data.files));
    };
    this.removeDevicePasteListener?.();
    host.addEventListener("paste", pasteFiles);
    this.removeDevicePasteListener = () => host.removeEventListener("paste", pasteFiles);
    field.addEventListener("dragover", event => {
      if (!event.dataTransfer || !Array.from(event.dataTransfer.types).includes("Files")) return;
      event.preventDefault();
      event.stopPropagation();
      event.dataTransfer.dropEffect = "copy";
      choose.addClass("is-active");
      choose.setText("Drop files to attach");
    });
    const endDrag = () => { choose.removeClass("is-active"); choose.setText("Upload files…"); };
    field.addEventListener("dragleave", event => {
      const NodeType = field.ownerDocument.defaultView?.Node;
      if (!NodeType || !(event.relatedTarget instanceof NodeType) || !field.contains(event.relatedTarget)) endDrag();
    });
    field.addEventListener("drop", event => {
      if (!event.dataTransfer || !Array.from(event.dataTransfer.types).includes("Files")) return;
      event.preventDefault();
      event.stopPropagation();
      endDrag();
      const files = Array.from(event.dataTransfer.files);
      if (files.length) stage(files);
      else setHint("Choose individual files to attach.");
    });
    return render;
  }

  onClose(): void {
    if (this.draftTimer !== undefined) this.storeDraft();
    this.removeDevicePasteListener?.();
    this.removeDevicePasteListener = undefined;
    this.deviceFiles.length = 0;
    for (const suggest of this.suggests.splice(0)) suggest.close();
    // The docked footer lives in the frame, not the body, so emptying the body leaves it behind.
    this.footerEl?.remove();
    this.footerEl = null;
    this.contentEl.empty();
    super.onClose();
  }

  close(): void {
    if (this.containerEl?.classList.contains("is-closing")) {
      super.close();
      return;
    }
    if (this.pendingAction || this.pendingSave || this.discardPending) return;
    if (!this.snapshotDraft()) return super.close();
    const session = this.captureModalSession();
    const focus = this.lastFormFocus;
    this.discardPending = true;
    void confirmDialog(this.app, {
      title: "Discard this draft?",
      message: "Your changes will not be saved.",
      cancelText: "Keep editing",
      confirmText: "Discard",
      destructive: true,
    }).then((discard) => {
      if (!this.isModalSessionCurrent(session)) return;
      this.discardPending = false;
      if (discard) {
        this.storeDraft(true);
        super.close();
      }
      else if (focus && this.contentEl.contains(focus)) focus.focus({ preventScroll: true });
    });
  }

  private queueDraft(): void {
    if (this.pendingSave || this.containerEl?.classList.contains("is-closing")) return;
    clearTimeout(this.draftTimer);
    this.draftTimer = setTimeout(() => this.storeDraft(), 250);
  }

  private storeDraft(clear = false): void {
    clearTimeout(this.draftTimer);
    this.draftTimer = undefined;
    try {
      this.app.saveLocalStorage?.(this.draftKey, clear ? null : this.snapshotDraft());
    } catch { /* Local storage is best effort. */ }
  }

  private snapshotDraft(): EntryDraft | null {
    const draft: EntryDraft = {
      inputs: Object.fromEntries(Array.from(this.contentEl.querySelectorAll<HTMLInputElement>("input[type=text]"), input => [input.id, input.value])),
      template: this.template,
      picks: [...this.pickFields].flatMap(([field, picker]) => picker.picks().map<DraftPick>(candidate =>
        [field, candidate.kind, candidate.file.path, candidate.name, candidate.heading])),
      files: [...this.deviceFiles.map(file => ({ name: file.name, path: localFilePath(file) || undefined })), ...(this.missingDraftFiles ?? [])],
    };
    return this.missingDraftFiles || JSON.stringify(draft) !== JSON.stringify(this.openingDraft) ? draft : null;
  }

  private restoreDraft(select: HTMLSelectElement | null, renderFiles: () => void): void {
    let draft: EntryDraft | null;
    try { draft = this.app.loadLocalStorage?.(this.draftKey); }
    catch { return; }
    if (!draft) return;
    this.plasmidEdited = true;
    this.missingDraftFiles = draft.files;
    this.links = {};
    for (const [field, kind, path, name, heading] of draft.picks) {
      const file = this.app.vault.getAbstractFileByPath(path);
      if (file instanceof TFile) this.pickFields.get(field)?.pick({ kind, name, heading, file, detail: path });
    }
    this.contentEl.querySelectorAll<HTMLInputElement>("input[type=text]").forEach(input => {
      input.value = draft.inputs[input.id] ?? "";
    });
    if (this.projectInput?.value && !this.links.project) {
      this.projectTyped = true;
      this.resolveTypedProject();
    }
    if (select) {
      this.templateChosenByUser = true;
      select.value = this.template = draft.template;
    }
    if (!draft.files.length) return;
    this.restoringFiles = true;
    const session = this.captureModalSession();
    void Promise.all(draft.files.map(async ({ name, path }) => {
      if (!path) return null;
      try {
        const info = await fs.stat(path);
        if (!info.isFile() || info.size > MAX_DEVICE_FILE_SIZE) return null;
        await fs.access(path, constants.R_OK);
        // Keep the file disk-backed until the entry's normal upload reads it.
        return Object.assign(await openAsBlob(path), { name, path, lastModified: info.mtimeMs, webkitRelativePath: "" });
      } catch { return null; }
    })).then(files => {
      if (!this.isModalSessionCurrent(session)) return;
      this.restoringFiles = false;
      this.missingDraftFiles = draft.files.filter((_, index) => {
        const file = files[index];
        if (!file) return true;
        this.deviceFiles.push(file);
        return false;
      });
      renderFiles();
    });
  }

  /** Apply a delayed plasmid candidate without replacing text the user entered. */
  prefillPlasmidLinkIfEmpty(file: TFile | null): void {
    if (!file || this.plasmidEdited || this.links.plasmid || !this.contentEl.isConnected) return;
    const input = this.contentEl.querySelector<HTMLInputElement>("#molbio-notebook-entry-plasmid");
    if (!input || input.value.trim()) return;
    const candidate: EntryLinkCandidate = {
      kind: "plasmid",
      file,
      name: file.basename,
      detail: file.path,
    };
    this.links.plasmid = candidate;
    input.value = candidate.name;
    if (this.openingDraft) {
      this.openingDraft.inputs[input.id] = candidate.name;
      this.openingDraft.picks.push(["plasmid", "plasmid", file.path, candidate.name, undefined]);
    }
    this.renderPreview();
  }

  private pluginHost(): NotebookEntryPluginHost | undefined {
    const registry = (this.app as unknown as {
      plugins?: { plugins?: Record<string, NotebookEntryPluginHost> };
    }).plugins?.plugins;
    return getMolBioPlugin<NotebookEntryPluginHost>(registry);
  }

  /** Validate the title inline, then run the single-flight create. */
  private submit(): void {
    if (!this.createBtn || this.pendingAction || this.contentEl.querySelector("select")?.value === "") return;
    if (this.createBtn.getAttribute("aria-busy") === "true") return;
    if (!this.validateProjectSelection()) return;
    const target = this.entryOptions.addTo;
    const project = this.links.project;
    if (target) {
      if (!this.hasPicks()) return;
      this.runAction(this.createBtn, "Adding…", async () => { await this.savePicks(target, project); });
      return;
    }
    if (this.titleInput.value.trim().length === 0) {
      this.setTitleError("Enter a title.");
      this.titleInput.focus();
      return;
    }
    this.runAction(this.createBtn, "Creating…", async () => { await this.savePicks(undefined, project); });
  }

  private async savePicks(target: TFile | undefined, project?: EntryLinkCandidate): Promise<boolean> {
    if (this.pendingSave) return this.pendingSave;
    // Keep the reviewed draft fixed until a write succeeds, fails, or is cancelled.
    const form = this.contentEl.querySelector<HTMLElement>(".molbio-notebook-entry-form");
    if (form) form.inert = true;
    for (const suggest of this.suggests) suggest.close();
    const saving = this.deviceFiles?.length ? this.commitUploads(target, project)
      : target ? this.addToEntry(target, project) : this.createEntry(project);
    this.pendingSave = saving.finally(() => {
      if (form) form.inert = false;
      this.pendingSave = null;
    });
    return this.pendingSave;
  }

  private async commitUploads(target: TFile | undefined, project?: EntryLinkCandidate): Promise<boolean> {
    const session = this.captureModalSession();
    const title = this.titleInput?.value.trim();
    const template = this.template;
    const entryPath = this.addToPath ?? (target ? target.path : notebookEntryPath(this.folder, this.buildSelectedNote(title ?? "").suggestedPath));
    const batch = new EntryUploads(this.app, [...this.deviceFiles], () => {
      if (!this.isModalSessionCurrent(session) || this.template !== template || this.titleInput?.value.trim() !== title) {
        throw new Error("Entry details changed. Review the files and save again.");
      }
    });
    try {
      if (target) {
        const baseline = await this.app.vault.read(target);
        if (this.app.vault.getAbstractFileByPath(entryPath) !== target || !entryScope(this.app)(entryPath)
          || (this.entryOptions.baseline !== undefined && baseline !== this.entryOptions.baseline) || openEditorsDiffer(this.app, entryPath, baseline)) {
          throw new Error(`${target.basename} changed. Reopen the entry before attaching files.`);
        }
        const files = await batch.stage(entryPath);
        this.snapshotUploads(files);
        await this.addToEntry(target, project, files, () => { batch.savedOwner = entryPath; });
      } else {
        await this.createEntry(project, batch);
      }
    } catch (error) {
      notify.error("Attach files to notebook entry", error);
    } finally {
      try {
        await batch.finish();
      } catch (error) {
        notify.warn(error instanceof Error ? error.message : String(error));
      }
    }
    return !!batch.savedOwner;
  }

  private snapshotUploads(files: EntryLinkCandidate[]): void {
    for (const candidate of files) {
      const { file } = candidate;
      this.pickSnapshots.set(candidate, { path: file.path, mtime: file.stat.mtime, size: file.stat.size });
    }
  }

  private validateProjectSelection(): boolean {
    if (this.projectTyped ? this.resolveTypedProject() : this.validatePickedProject(this.links.project)) return true;
    this.renderPreview();
    this.projectInput?.focus();
    return false;
  }

  private runAction(button: HTMLButtonElement, busyLabel: string, action: () => Promise<void>): void {
    if (this.pendingAction || this.restoringFiles || this.containerEl?.classList.contains("is-closing")) return;
    void withBusyButton(button, busyLabel, async () => {
      this.pendingAction = true;
      this.cancelBtn.disabled = true;
      try {
        await action();
      } finally {
        this.cancelBtn.disabled = false;
        this.pendingAction = false;
      }
    });
  }

  private validatePickedProject(
    project: EntryLinkCandidate | undefined,
    expectedPath = project?.file.path,
    isProject = !project || isLinkableProject(this.app.metadataCache.getFileCache(project.file)?.frontmatter),
  ): boolean {
    if (!project) return true;
    const { file } = project;
    const valid = isProject && file.path === expectedPath && this.app.vault.getAbstractFileByPath(file.path) === file && entryScope(this.app)(file.path);
    if (this.links.project === project) {
      this.setProjectError(valid ? null : "That note is no longer a project. Pick another or clear the field.");
    }
    return valid;
  }

  private pickedFiguresAreCurrent(): boolean {
    return this.figures.every(candidate => {
      const path = this.pickSnapshots.get(candidate)?.path;
      return path === candidate.file.path && this.app.vault.getAbstractFileByPath(path) === candidate.file;
    });
  }

  private validatePickedAttachmentsBeforeWrite(candidates: readonly EntryLinkCandidate[], excludePath?: string): boolean {
    for (const candidate of candidates) {
      const snapshot = this.pickSnapshots?.get(candidate) ?? {
        path: candidate.file.path,
        mtime: candidate.file.stat?.mtime,
        size: candidate.file.stat?.size,
      };
      if (!revalidateAttachmentCandidate(this.app, candidate, snapshot, excludePath)) {
        return false;
      }
    }
    return true;
  }

  private async verifyProjectBeforeWrite(project: EntryLinkCandidate, path: string): Promise<boolean> {
    const source = await this.app.vault.read(project.file).catch(() => null);
    return source !== null && isLinkableProject(parseSourceFrontmatter(source).frontmatter) && this.projectEditorsEligible(path);
  }

  private projectEditorsEligible(path: string): boolean {
    const editors = this.app.workspace?.getLeavesOfType?.("markdown") ?? [];
    return editors.every(({ view }) => !(view instanceof MarkdownView) || view.file?.path !== path
      || view.getMode?.() === "preview" || isLinkableProject(parseSourceFrontmatter(view.editor.getValue()).frontmatter));
  }

  private resolveTypedProject(): boolean {
    const name = this.projectInput?.value.trim() ?? "";
    delete this.links.project;
    if (!name) {
      this.setProjectError(null);
      return true;
    }
    const matches = loadProjectLinkCandidates(this.app).filter((candidate) => candidate.name.toLowerCase() === name.toLowerCase());
    if (matches.length === 1) {
      this.links.project = matches[0];
      this.setProjectError(null);
      return true;
    }
    // The field shows the name, so the footer's two lines need only the problem and the fix.
    this.setProjectError(matches.length > 1
      ? "Several projects have this name. Pick one from the list."
      : "No such project. Pick one from the list or clear the field.");
    return false;
  }

  private setProjectError(message: string | null): void {
    if (!this.projectInput || !this.projectErrorEl) return;
    if (this.projectErrorEl.textContent !== (message ?? "")) this.projectErrorEl.setText(message ?? "");
    this.projectInput.setAttribute("aria-invalid", String(message !== null));
    if (message === null) this.projectInput.removeAttribute("aria-describedby");
    else this.projectInput.setAttribute("aria-describedby", this.projectErrorEl.id);
    if (this.createBtn) {
      this.createBtn.disabled = message !== null;
      // The reason sits beside the button in the footer, and names why it is off.
      if (message === null) this.createBtn.removeAttribute("aria-describedby");
      else this.createBtn.setAttribute("aria-describedby", this.projectErrorEl.id);
      if (message === null && this.createBtn.getAttribute("aria-busy") !== "true") this.createBtn.removeAttribute("aria-disabled");
    }
  }

  private setTitleError(message: string | null): void {
    if (!this.titleErrorEl) return;
    this.titleErrorEl.setText(message ?? "");
    this.titleErrorEl.hidden = message === null;
    this.titleInput.setAttribute("aria-invalid", message === null ? "false" : "true");
    if (message === null) this.titleInput.removeAttribute("aria-describedby");
    else this.titleInput.setAttribute("aria-describedby", this.titleErrorEl.id);
  }

  /**
   * Plain Enter creates the entry. Leave IME composition (keyCode 229 on
   * older WebKit) and modified Enter alone; Mod+Enter is the scope shortcut.
   * In a picker, Enter first picks the highlighted suggestion.
   */
  private submitOnEnter(event: KeyboardEvent, pickerOpen = false): void {
    if (event.key !== "Enter" || event.isComposing || event.keyCode === 229) return;
    if (event.shiftKey || event.altKey || event.metaKey || event.ctrlKey) return;
    if (pickerOpen || event.defaultPrevented || event === this.lastPickEvent) return;
    event.preventDefault();
    this.submit();
  }

  private addCreatorButton(
    parent: HTMLElement,
    label: string,
    open: EntryItemCreator,
    pick: (candidate: EntryLinkCandidate) => void,
  ): void {
    const button = parent.createEl("button", { text: label, attr: { type: "button" } });
    button.addEventListener("click", () => {
      this.runAction(button, label, async () => {
        const session = this.captureModalSession();
        const isCurrent = () => this.isModalSessionCurrent(session);
        let picked = false;
        try {
          await open((candidate) => {
            if (!isCurrent()) return;
            pick(candidate);
            picked = true;
          }, isCurrent);
          if (picked && isCurrent()) this.createBtn?.focus({ preventScroll: true });
        } catch (error) {
          notify.error(label, error);
        }
      });
    });
  }

  /** An optional picker that links a plasmid or a primer from the new entry. */
  private createLinkField(
    form: HTMLElement,
    kind: EntryLinkKind,
    label: string,
    placeholder: string,
    candidates: () => Promise<readonly EntryLinkCandidate[]>,
    emptyPlaceholder?: string,
  ): (candidate: EntryLinkCandidate) => void {
    const field = form.createDiv({ cls: "molbio-notebook-entry-field molbio-notebook-entry-link-field" });
    const inputId = `molbio-notebook-entry-${kind}`;
    const labelEl = field.createEl("label", { attr: { for: inputId }, text: label });
    const input = field.createEl("input", {
      attr: {
        id: inputId,
        type: "text",
        name: inputId,
        autocomplete: "off",
        spellcheck: "false",
        placeholder,
      },
    }) as HTMLInputElement;
    const projectValidation = kind === "project";
    if (projectValidation) {
      this.projectInput = input;
      this.projectErrorEl = field.createDiv({
        cls: "molbio-notebook-entry-project-error",
        attr: { id: `${inputId}-error`, "aria-live": "polite" },
      });
      input.setAttribute("aria-invalid", "false");
    }
    // Project (or Linked plasmid when Project is absent) can receive the dialog's initial focus.
    const single = kind === "plasmid" || kind === "project";
    const selected = kind === "material" ? this.materials
      : kind === "figure" ? this.figures
        : kind === "trace" || kind === "attachment" ? this.attachments
          : this.primers;
    const openOnFocus = kind !== "project" && !(this.entryOptions.addTo && this.suggests.length === 0);
    const suggest = new EntryLinkSuggest(this.app, input, async () => (await candidates()).filter(
      (candidate) => (kind !== "figure" && kind !== "trace" && kind !== "attachment")
        || !selected.some((item) => item.file.path === candidate.file.path && item.name === candidate.name),
    ), openOnFocus);
    this.suggests.push(suggest);
    // Add to entry shows its picks in the Adds list, so nothing grows under the fields.
    const selectedPrimers = !single && !this.entryOptions.addTo ? field.createDiv({ cls: "molbio-notebook-entry-selected-primers" }) : null;
    const renderPrimers = (): void => {
      if (!selectedPrimers) return;
      selectedPrimers.empty();
      for (const primer of selected) {
        const chip = selectedPrimers.createDiv({ cls: "molbio-notebook-entry-selected-primer" });
        chip.createSpan({ text: primer.name });
        const remove = chip.createEl("button", { text: "Remove", attr: { type: "button", "aria-label": `Remove ${primer.name}` } });
        remove.addEventListener("click", () => {
          if (this.pendingSave) return;
          selected.splice(selected.indexOf(primer), 1);
          if (kind === "figure") this.figureChoices = undefined;
          if (kind === "trace") this.attachmentChoices = undefined;
          renderPrimers();
          this.renderPreview();
        });
      }
    };
    renderPrimers();
    const pick = (candidate: EntryLinkCandidate): void => {
      this.pickSnapshots.set(candidate, {
        path: candidate.file.path,
        mtime: candidate.file.stat?.mtime,
        size: candidate.file.stat?.size,
      });
      if (!single) {
        if (!selected.some((item) => item.file.path === candidate.file.path && item.name === candidate.name)) {
          selected.push(candidate);
        }
        suggest.setValue("");
        renderPrimers();
      } else {
        this.links[kind] = candidate;
        suggest.setValue(candidate.name);
        if (projectValidation) {
          this.projectTyped = false;
          this.validatePickedProject(candidate);
        }
      }
      suggest.close();
      input.placeholder = placeholder;
      this.renderPreview();
    };
    suggest.onSelect((candidate, event) => {
      if (this.pendingSave) return;
      this.lastPickEvent = event;
      pick(candidate);
    });
    input.addEventListener("input", () => {
      if (this.pendingSave) return;
      if (kind === "plasmid") this.plasmidEdited = true;
      if (projectValidation) {
        // Clicking an already picked value opens suggestions via a synthetic input event.
        if (!this.projectTyped && this.links.project?.name === input.value) return;
        this.projectTyped = true;
        this.resolveTypedProject();
        this.renderPreview();
        return;
      }
      const picked = !single ? undefined : this.links[kind];
      if (picked && input.value !== picked.name) {
        delete this.links[kind];
        this.renderPreview();
      }
    });
    input.addEventListener("keydown", (event) => this.submitOnEnter(event, suggest.isShowing));
    input.addEventListener("focus", () => {
      void candidates().then((list) => {
        if (list.length === 0 && input.isConnected) {
          input.placeholder = emptyPlaceholder ?? (kind === "plasmid" ? "No plasmids in this vault yet" : kind === "project" ? "No projects yet" : kind === "primer" ? "No primer library yet"
            : kind === "figure" ? "No plasmids, gels or alignments yet"
              : kind === "trace" || kind === "attachment" ? "No traces, CSVs or files in scope yet"
                : "No stocks or primers yet");
        }
      });
    }, { once: true });
    this.pickFields.set(kind, {
      label,
      pick,
      picks: () => single ? [this.links[kind]].filter(pick => !!pick) : selected,
      // Add to entry: how many this field adds, shown on its label but not read as part of its name.
      count: this.entryOptions.addTo && !single
        ? labelEl.createSpan({ cls: "molbio-notebook-entry-pick-count", attr: { "aria-hidden": "true" } }) : undefined,
      remove: (candidate) => {
        if (this.pendingSave) return;
        if (!single) {
          const index = selected.indexOf(candidate);
          if (index >= 0) selected.splice(index, 1);
          if (kind === "figure") this.figureChoices = undefined;
          if (kind === "trace") this.attachmentChoices = undefined;
          return;
        }
        if (this.links[kind] !== candidate) return;
        delete this.links[kind];
        suggest.setValue("");
        if (kind === "plasmid") this.plasmidEdited = true;
        if (projectValidation) {
          this.projectTyped = false;
          this.setProjectError(null);
        }
      },
    });
    return pick;
  }

  private renderPreview(): void {
    if (!this.previewEl) return;
    this.queueDraft();
    this.previewEl.empty();
    if (this.missingDraftFiles) {
      const lines = ["Draft restored."];
      const count = this.missingDraftFiles.length;
      if (count && !this.restoringFiles) lines.push(`Reselect ${count} file${count === 1 ? "" : "s"}: ${this.missingDraftFiles.map(file => file.name).join(", ")}`);
      for (const text of lines) this.previewEl.createEl("p", { cls: "molbio-notebook-entry-lede", text });
    }
    if (this.createBtn) this.createBtn.disabled = this.restoringFiles || this.projectInput?.getAttribute("aria-invalid") === "true"
      || (!!this.entryOptions.addTo && !this.hasPicks());
    if (this.entryOptions.addTo) {
      this.renderAddsList(this.previewEl);
      return;
    }
    const fileNames = [...this.attachments, ...(this.deviceFiles ?? [])].map(file => file.name);
    const title = this.titleInput?.value.trim() ?? "";
    const built = this.buildSelectedNote(title);
    this.previewEl.createEl("h4", { text: "Creates" });
    const list = this.previewEl.createEl("ul");
    list.createEl("li", {
      text: title
        ? `Note: ${notebookEntryPath(this.folder, built.suggestedPath)}`
        : `Folder: ${this.folder || "top level"}`,
    });
    const sections = notebookSectionHeadings(built.markdown);
    if (sections.length > 0) {
      const shown = sections.slice(0, MAX_PREVIEW_SECTIONS).join(", ");
      const more = sections.length - MAX_PREVIEW_SECTIONS;
      list.createEl("li", { text: `Sections: ${shown}${more > 0 ? `, and ${more} more` : ""}` });
    }
    list.createEl("li", this.links.project
      ? { cls: "molbio-notebook-entry-project-preview", text: `Project: ${this.links.project.name}` }
      : { cls: "molbio-notebook-entry-project-preview", attr: { "aria-hidden": "true" } });
    const linked = this.pickedLinkNames();
    if (linked.length > 0) list.createEl("li", { text: `Links to: ${linked.join(", ")}` });
    if (this.figures.length > 0) list.createEl("li", { text: `Figures: ${this.figures.map((figure) => figure.name).join(", ")}` });
    if (fileNames.length > 0) list.createEl("li", { text: `Files: ${fileNames.join(", ")}` });
  }

  private hasPicks(): boolean {
    return !!this.links.project || !!this.links.plasmid || this.primers.length + this.materials.length + this.figures.length + this.attachments.length + (this.deviceFiles?.length ?? 0) > 0;
  }

  private pickedLinkNames(): string[] {
    return [this.links.plasmid?.name, ...this.primers.map((primer) => primer.name), ...this.materials.map((item) => item.name)]
      .filter((name): name is string => !!name);
  }

  /**
   * Add to entry: the one place picks show. Each field with picks has one line,
   * named as the field is, so a name picked as a primer and as a material reads
   * clearly; each pick has its own remove button. The list keeps a fixed height
   * and scrolls, so picking or removing never moves the fields or the footer.
   */
  private renderAddsList(preview: HTMLElement): void {
    const lines: { label: string; picks: { pick: object; name: string; remove: () => void }[] }[] = [];
    for (const [kind, field] of this.pickFields) {
      const files = kind === "trace" ? this.deviceFiles : [];
      const picks = [
        ...field.picks().map((pick) => ({ pick, name: pick.name, remove: () => field.remove(pick) })),
        // Files from the device are copied on save; they follow the vault files they join.
        ...files.map((file) => ({ pick: file, name: file.name, remove: () => {
          if (this.pendingAction || this.pendingSave) return;
          const index = this.deviceFiles.indexOf(file);
          if (index >= 0) this.deviceFiles.splice(index, 1);
        } })),
      ];
      // In a short window the list is below the fold, so the field's label confirms a pick, as the heading does.
      field.count?.setText(picks.length > 0 ? ` · ${picks.length}` : "");
      if (picks.length > 0) lines.push({ label: field.label, picks });
    }
    const total = lines.reduce((sum, { picks }) => sum + picks.length, 0);
    preview.createEl("h4", { text: total > 0 ? `Adds · ${total}` : "Adds" });
    const list = preview.createEl("ul", { attr: { tabindex: "0", "aria-label": "Adds" } });
    if (total === 0) list.createEl("li", { text: "Nothing picked yet" });
    // Scroll only the list, never the dialog around it.
    const reveal = (box: HTMLElement, item: HTMLElement): void => {
      const outer = box.getBoundingClientRect();
      const inner = item.getBoundingClientRect();
      if (inner.top < outer.top) box.scrollTop -= outer.top - inner.top;
      else if (inner.bottom > outer.bottom) box.scrollTop += inner.bottom - outer.bottom;
    };
    let index = 0;
    let fresh: HTMLElement | null = null;
    for (const { label, picks } of lines) {
      // A label column, then the picks, which wrap under the first pick.
      const row = list.createEl("li", { cls: "molbio-notebook-entry-add-line" });
      row.createSpan({ text: label });
      const items = row.createSpan();
      for (const { pick, name, remove: removePick } of picks) {
        const position = index++;
        const token = items.createSpan({ cls: "molbio-notebook-entry-add-pick" });
        token.createSpan({ text: name });
        const remove = token.createEl("button", {
          cls: "clickable-icon",
          text: "×",
          attr: { type: "button", "aria-label": `Remove ${name} from ${label}` },
        });
        remove.addEventListener("click", () => {
          removePick();
          this.renderPreview();
          // Focus moves to the next remove button, else the previous one, else the list.
          const next = this.previewEl?.querySelector<HTMLElement>("ul");
          if (!next) return;
          const buttons = next.querySelectorAll<HTMLButtonElement>("button");
          const target = buttons[Math.min(position, buttons.length - 1)] ?? next;
          target.focus({ preventScroll: true });
          if (target !== next) reveal(next, target);
        });
        if (!this.addsShown.has(pick)) fresh = token;
      }
    }
    this.addsShown = new Set(lines.flatMap(({ picks }) => picks.map(({ pick }) => pick)));
    list.scrollTop = this.addsScrollTop;
    if (fresh) reveal(list, fresh);
    this.addsScrollTop = list.scrollTop;
    list.addEventListener("scroll", () => { this.addsScrollTop = list.scrollTop; });
  }

  private renderTemplateSummary(
    options: readonly { id: string; description: string; baseTemplate?: NotebookTemplateId }[] = [...this.userTemplates, ...getNotebookTemplateOptions()],
  ): void {
    if (!this.templateSummaryEl) return;
    const option = options.find((candidate) => candidate.id === this.template);
    const project = (option?.baseTemplate ?? option?.id) === "project-record";
    this.titleEl?.setText(project ? "New project" : "New notebook entry");
    this.titleInput.placeholder = project ? "e.g. GFP expression in E. coli" : "e.g. Colony PCR of plate 3";
    this.createBtn?.setText(project ? "Create project" : "Create entry");
    this.templateSummaryEl.setText(option?.description ?? "Structured MolBio notebook record.");
  }

  private buildSelectedNote(title: string, project?: string) {
    const user = this.userTemplates.find((template) => template.id === this.template);
    const built = user
      ? buildNotebookUserTemplateNote(user, title, undefined, undefined, project)
      : buildNotebookTemplateNote({ template: this.template as NotebookTemplateId, title });
    return { ...built, markdown: normalizeCreatedEntryKind(built.markdown) };
  }

  private async createEntry(project?: EntryLinkCandidate, batch?: EntryUploads): Promise<boolean> {
    const session = this.captureModalSession();
    const title = this.titleInput.value.trim();
    if (title.length === 0) {
      this.setTitleError("Enter a title.");
      this.titleInput.focus();
      return false;
    }
    let savedPath: string | null = null;
    let primerHeadingsMissing = false;
    try {
      const built = this.buildSelectedNote(title);
      const folder = this.folder;
      const intendedPath = notebookEntryPath(folder, built.suggestedPath);
      const projectPath = project?.file.path;
      const draft = project ? this.buildSelectedNote(title, entryProjectPropertyLink(this.app, project.file, intendedPath)) : built;
      if (/\r(?!\n)/.test(draft.markdown)) {
        notify.warn(UNSUPPORTED_ENTRY_LINE_ENDINGS);
        return false;
      }
      const selectedAttachments = [...(this.attachments ?? [])];
      const body = withCreatedEntryId(this.withLinks(draft.markdown, intendedPath, project), createMolBioId("mbp"));
      const primerTargets = [...this.primers, ...this.materials];
      const pickedSources = [...primerTargets, ...(this.figures ?? []), ...selectedAttachments];
      await afterFirstPaint();
      if (!this.isModalSessionCurrent(session)) return false;
      if (folder) {
        const existingFolder = this.app.vault.getAbstractFileByPath(folder);
        if (!existingFolder) {
          await this.app.vault.createFolder(folder);
          if (!this.isModalSessionCurrent(session)) return false;
        } else if (!(existingFolder instanceof TFolder)) {
          notify.warn(`A file named "${folder}" blocks the notebook folder. Rename it or change the notebook folder in settings.`);
          return false;
        }
      }

      const templatePath = this.userTemplates?.find(template => template.id === this.template)?.path;
      const templateFile = templatePath ? this.app.vault.getAbstractFileByPath(templatePath) : null;
      let ownerPath = intendedPath;
      const options: NonNullable<Parameters<typeof writeVaultTextWithCollisionPrompt>[3]> = {
        protectedFiles: [
          this.launchProject, project?.file, this.links?.plasmid?.file,
          templateFile && templateFile instanceof TFile ? templateFile : undefined,
          ...pickedSources.map(candidate => candidate.file),
        ],
        transformOverwrite: (current, replacement) => {
          if (!this.pickedFiguresAreCurrent()) throw new Error(STALE_FIGURE);
          return preserveEntryOverwritePrivacy(this.app, intendedPath, current, replacement);
        },
        canWrite: async () => {
          if (!this.isModalSessionCurrent(session)) return false;
          if (project && projectPath !== undefined) {
            const isProject = await this.verifyProjectBeforeWrite(project, projectPath);
            if (!this.isModalSessionCurrent(session) || !this.validatePickedProject(project, projectPath, isProject)) return false;
          }
          if (!this.pickedFiguresAreCurrent()) {
            notify.warn(STALE_FIGURE);
            return false;
          }
          if (!this.validatePickedAttachmentsBeforeWrite(selectedAttachments)) {
            notify.warn("An attached trace or file changed or is no longer available. Pick the attachment again.");
            return false;
          }
          return true;
        },
        commit: async (write) => {
          let entrySaved = false;
          try {
            await ensurePrimerLinkTargets(this.app, primerTargets, async () => {
              await write();
              entrySaved = true;
              if (batch) batch.savedOwner = ownerPath;
            }, !!project);
          } catch (error) {
            if (!project || !entrySaved) throw error;
            primerHeadingsMissing = true;
          }
        },
      };
      const path = batch
        ? await writeVaultTextWithCollisionPromptBuilt(this.app, intendedPath, async resolvedPath => {
          ownerPath = resolvedPath;
          const files = await batch.stage(resolvedPath);
          this.snapshotUploads(files);
          selectedAttachments.push(...files);
          const link = (candidate: EntryLinkCandidate) => entryLinkMarkdown(this.app, candidate, resolvedPath);
          return withUploadedArtifacts(insertEntryLinks(body, {
            trace: files.filter(candidate => candidate.kind === "trace").map(link),
            attachment: files.filter(candidate => candidate.kind === "attachment").map(link),
          }), files);
        }, undefined, options)
        : await writeVaultTextWithCollisionPrompt(this.app, intendedPath, body, options);
      if (path === null) return false;
      savedPath = path;
      this.storeDraft(true);
      const file = this.app.vault.getAbstractFileByPath(path);
      if (!(file instanceof TFile)) {
        throw new Error(`Created notebook entry is not available at ${path}.`);
      }
      if (built.markdown.includes("<%")) await this.processTemplater(file);
      if (!this.isModalSessionCurrent(session)) return true;
      void this.rememberTemplate();
      // Close before opening the note: the modal restores focus to its opener
      // on close, which would otherwise pull focus out of the new editor.
      this.closeNow();
      await this.openAtFirstSection(file);
      const where = file.parent && file.parent.path !== "/" ? file.parent.path : "the vault root";
      const message = `Created "${file.basename}" in ${where}`;
      if (primerHeadingsMissing) notify.warn(`${message}. Some primer links may be missing headings in the primer library.`);
      else notify.ok(message);
      return true;
    } catch (err) {
      if (savedPath !== null) {
        if (this.isModalSessionCurrent(session)) this.closeNow();
        notify.error(`Saved "${savedPath}". Opening the entry`, err);
        return true;
      }
      if (err instanceof PrimerLinkRollbackError) {
        notify.warn(`Create notebook entry failed. ${err.message}`);
        return false;
      }
      if (!this.isModalSessionCurrent(session)) return false;
      if (err instanceof EntryProjectPropertiesError) notify.warn(err.message);
      else notify.error("Create notebook entry", err);
      return false;
    }
  }

  private async processTemplater(file: TFile): Promise<void> {
    const registry = (this.app as unknown as {
      plugins?: { plugins?: Record<string, { templater?: { overwrite_file_commands?: (file: TFile) => Promise<void> } }> };
    }).plugins?.plugins;
    const templater = registry?.["templater-obsidian"]?.templater;
    const process = templater?.overwrite_file_commands;
    if (!process) {
      notify.warn("Templater tags were left unchanged; Templater's processing API is unavailable");
      return;
    }
    try {
      await process.call(templater, file);
    } catch (error) {
      notify.error("Process Templater tags", error);
    }
  }

  /** Links and the project chosen in the pickers, written relative to the entry's path. */
  private withLinks(markdown: string, sourcePath: string, project?: EntryLinkCandidate, selectedAttachments = this.attachments ?? []): string {
    const links: { plasmid?: string; primer?: string[]; material?: string[]; trace?: string[]; attachment?: string[] } = {};
    if (this.links.plasmid) links.plasmid = entryLinkMarkdown(this.app, this.links.plasmid, sourcePath);
    if (this.primers.length > 0) links.primer = this.primers.map((candidate) => entryLinkMarkdown(this.app, candidate, sourcePath));
    if (this.materials.length > 0) links.material = this.materials.map((candidate) => entryLinkMarkdown(this.app, candidate, sourcePath));
    const traces = selectedAttachments.filter((candidate) => candidate.kind === "trace");
    const attachments = selectedAttachments.filter((candidate) => candidate.kind !== "trace");
    if (traces.length > 0) links.trace = traces.map((candidate) => entryLinkMarkdown(this.app, candidate, sourcePath));
    if (attachments.length > 0) links.attachment = attachments.map((candidate) => entryLinkMarkdown(this.app, candidate, sourcePath));
    const linked = insertEntryFigures(insertEntryLinks(markdown, links), this.figures.map((candidate) => entryLinkMarkdown(this.app, candidate, sourcePath)));
    return this.withProject(linked, sourcePath, project);
  }

  /** A picked project replaces a new entry's template project. */
  private withProject(markdown: string, sourcePath: string, project?: EntryLinkCandidate): string {
    if (!project) return markdown;
    return withEntryProject(markdown, entryProjectPropertyLink(this.app, project.file, sourcePath), entryLinkMarkdown(this.app, project, sourcePath),
      { keepExisting: !!this.entryOptions.addTo, templateBody: !this.entryOptions.addTo });
  }

  /**
   * Write the picked items into the existing note in one atomic edit. The
   * note's text was read when the dialog opened; if it changed since, nothing
   * is written and the dialog stays open.
   */
  private async addToEntry(target: TFile, project?: EntryLinkCandidate, uploads: EntryLinkCandidate[] = [], didWrite?: () => void): Promise<boolean> {
    const session = this.captureModalSession();
    const sourcePath = this.addToPath ?? target.path;
    const projectPath = project?.file.path;
    const link = (candidate: EntryLinkCandidate) => entryLinkMarkdown(this.app, candidate, sourcePath);
    const embeds = this.figures.map(link);
    const primerTargets = [...this.primers, ...this.materials];
    const selectedAttachments = [...this.attachments, ...uploads];
    const pickedTraces = selectedAttachments.filter((candidate) => candidate.kind === "trace");
    const pickedAttachments = selectedAttachments.filter((candidate) => candidate.kind !== "trace");
    const links = {
      plasmid: this.links.plasmid ? [link(this.links.plasmid)] : [],
      primer: this.primers.map(link),
      material: this.materials.map(link),
      trace: pickedTraces.map(link),
      attachment: pickedAttachments.map(link),
    };
    if (!project && embeds.length + links.plasmid.length + links.primer.length + links.material.length + links.trace.length + links.attachment.length === 0) {
      notify.warn("Pick a construct, primer, stock, trace, file, figure or project to add.");
      return false;
    }
    let added = 0;
    let entrySaved = false;
    const projectChanged = new Error("The project changed while this dialog was open. Pick the project again.");
    const figureChanged = new Error(STALE_FIGURE);
    const attachmentChanged = new Error("An attached trace or file changed while this dialog was open. Pick the attachment again.");
    const changed = new Error(`${target.basename} changed while this dialog was open. Nothing was added; close the dialog and try again.`);
    const assertCurrentTarget = (): void => {
      if (!this.isModalSessionCurrent(session) || target.path !== sourcePath
        || this.app.vault.getAbstractFileByPath(sourcePath) !== target || !entryScope(this.app)(sourcePath)) throw changed;
    };
    const assertCurrentSource = (source: string): void => {
      assertCurrentTarget();
      if ((this.entryOptions.baseline !== undefined && source !== this.entryOptions.baseline) || (project && entryHasProject(source))
        || openEditorsDiffer(this.app, sourcePath, source)) throw changed;
    };
    let projectModified = false;
    const projectRef = project && this.app.vault.on?.("modify", (file) => {
      if (file === project.file || file.path === projectPath) projectModified = true;
    });
    const attachmentPaths = new Set(selectedAttachments.map((candidate) => this.pickSnapshots.get(candidate)?.path ?? candidate.file.path));
    const attachmentFiles = new Set(selectedAttachments.map((candidate) => candidate.file));
    let attachmentsModified = false;
    const isWatchedAttachment = (file: { path?: string } | null | undefined, oldPath?: string): boolean =>
      !!file && (attachmentFiles.has(file as TFile) || (typeof file.path === "string" && attachmentPaths.has(file.path)) || (typeof oldPath === "string" && attachmentPaths.has(oldPath)));
    const attachmentRefs = selectedAttachments.length > 0 ? [
      this.app.vault.on?.("modify", (file) => { if (isWatchedAttachment(file)) attachmentsModified = true; }),
      this.app.vault.on?.("rename", (file, oldPath) => { if (isWatchedAttachment(file, oldPath)) attachmentsModified = true; }),
      this.app.vault.on?.("delete", (file) => { if (isWatchedAttachment(file)) attachmentsModified = true; }),
    ].filter(Boolean) : [];
    try {
      assertCurrentTarget();
      const baseline = await this.app.vault.read(target);
      assertCurrentSource(baseline);
      // Any add (a project, a primer or both) indexes lines split on LF only: a lone CR would shift its offsets.
      if (/\r(?!\n)/.test(baseline)) {
        throw new EntryProjectPropertiesError(UNSUPPORTED_ADD_LINE_ENDINGS);
      }
      if (!this.pickedFiguresAreCurrent()) throw figureChanged;
      if (attachmentsModified || !this.validatePickedAttachmentsBeforeWrite(selectedAttachments, sourcePath)) {
        throw attachmentChanged;
      }
      // Validate Properties before a primer target can be materialized.
      const assigned = project ? this.withProject(baseline, sourcePath, project) : undefined;
      const revision = project && { ...project.file.stat };
      if (project && (projectPath === undefined || !await this.verifyProjectBeforeWrite(project, projectPath)
        || !this.validatePickedProject(project, projectPath))) throw projectChanged;
      await ensurePrimerLinkTargets(this.app, primerTargets, async () => {
        await this.app.vault.process(target, (source) => {
          assertCurrentSource(source);
          if (!this.pickedFiguresAreCurrent()) throw figureChanged;
          if (attachmentsModified || !this.validatePickedAttachmentsBeforeWrite(selectedAttachments, sourcePath)) {
            throw attachmentChanged;
          }
          if (project && (projectModified || !revision || projectPath === undefined || !this.validatePickedProject(project, projectPath)
            || project.file.stat.mtime !== revision.mtime || project.file.stat.size !== revision.size
            || !this.projectEditorsEligible(projectPath))) throw projectChanged;
          if (assigned !== undefined && source !== baseline) throw changed;
          const result = addToExistingEntry(assigned ?? source, links, embeds, sourcePath, this.app);
          added = result.added;
          return uploads.length ? withUploadedArtifacts(result.markdown, uploads) : result.markdown;
        });
        entrySaved = true;
        this.storeDraft(true);
        didWrite?.();
      }, !!project);
    } catch (err) {
      if (entrySaved) {
        notify.warn(`Added to ${target.basename}. Some primer links may be missing headings in the primer library.`);
        if (this.isModalSessionCurrent(session)) this.closeNow();
        return true;
      }
      if (err instanceof PrimerLinkRollbackError) {
        notify.warn(`Add to ${target.basename} failed. ${err.message}`);
        return false;
      }
      if (!this.isModalSessionCurrent(session)) return false;
      if (err instanceof Error && (err === changed || err === projectChanged || err === attachmentChanged || err === figureChanged || err instanceof EntryProjectPropertiesError)) notify.warn(err.message);
      else notify.error(`Add to ${target.basename}`, err);
      return false;
    } finally {
      if (projectRef) this.app.vault.offref?.(projectRef);
      for (const ref of attachmentRefs) if (ref) this.app.vault.offref?.(ref);
    }
    if (!this.isModalSessionCurrent(session)) return false;
    this.closeNow();
    const count = added + (project ? 1 : 0);
    notify.ok(count > 0
      ? `Added ${count} ${count === 1 ? "item" : "items"} to ${target.basename}`
      : `${target.basename} already links everything you picked`);
    return true;
  }

  /**
   * Open the entry the way MolBio opens notes (a Markdown tab, never the
   * workbench or Home), in editing mode, at the top of the note with the
   * cursor in the first section.
   */
  private async openAtFirstSection(file: TFile): Promise<void> {
    let userInteracted = false;
    const markInteraction = () => { userInteracted = true; };
    document.addEventListener("pointerdown", markInteraction, true);
    document.addEventListener("keydown", markInteraction, true);
    try {
      const leaf = await openMolBioNote(this.app, file, undefined, { created: true });
      if (leaf.view instanceof MarkdownView && leaf.view.getMode() !== "source") {
        const viewState = leaf.getViewState();
        await leaf.setViewState({ ...viewState, state: { ...viewState.state, mode: "source" } });
      }
      const view = leaf.view;
      if (!(view instanceof MarkdownView)) {
        document.removeEventListener("pointerdown", markInteraction, true);
        document.removeEventListener("keydown", markInteraction, true);
        return;
      }
      const editor = view.editor;
      const cursor = notebookEntryCursor(editor.getValue());
      editor.setCursor(cursor);
      // Show the title and properties first. The cursor line scrolls into view
      // only when it sits below the fold.
      editor.scrollTo(0, 0);
      editor.scrollIntoView({ from: cursor, to: cursor }, false);
      const focusEditor = () => {
        if (userInteracted || !document.hasFocus() || this.app.workspace.getActiveViewOfType(MarkdownView) !== view) return;
        if (!editor.hasFocus()) {
          editor.setCursor(cursor);
          editor.focus();
        }
      };
      const onActiveLeaf = this.app.workspace.on("active-leaf-change", (active) => {
        if (active === leaf) focusEditor();
      });
      const cleanup = () => {
        document.removeEventListener("pointerdown", markInteraction, true);
        document.removeEventListener("keydown", markInteraction, true);
        this.app.workspace.offref(onActiveLeaf);
      };
      focusEditor();
      window.setTimeout(focusEditor, 75);
      window.setTimeout(focusEditor, 200);
      window.setTimeout(() => { focusEditor(); cleanup(); }, 500);
    } catch (error) {
      document.removeEventListener("pointerdown", markInteraction, true);
      document.removeEventListener("keydown", markInteraction, true);
      throw error;
    }
  }

  private async rememberTemplate(): Promise<void> {
    if (this.requestedTemplate === "project-record" && !this.templateChosenByUser) return;
    const plugin = this.pluginHost();
    if (!plugin?.settings || plugin.settings.notebookLastTemplate === this.template) return;
    plugin.settings.notebookLastTemplate = this.template;
    try {
      await plugin.saveSettings?.();
    } catch {
      // Remembering the template is a convenience; the entry already exists.
    }
  }
}
