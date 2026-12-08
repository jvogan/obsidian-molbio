import { parseYaml, setIcon, type App, type TFile } from "obsidian";
import {
  getMolBioSchema,
  inferMolBioSchemaKey,
  stableMolBioObjectId,
  type MolBioObjectSchema,
  type MolBioSchemaField,
} from "../molbio-schema-registry";
import { createMolBioId } from "../plasmid/identity";
import { parseSourceFrontmatter } from "../util/source-frontmatter";
import { formatFeatureTypeLabel } from "../plasmid/feature-types";
import type { Feature, Plasmid } from "../plasmid/types";
import { isWholeRecordSourceFeature, plasmidFeatureCount } from "../plasmid/display-features";
import {
  computeMolBioLineageDepths,
  effectiveDirectVerification,
  directVerificationNeedsReview,
  effectiveMolBioNodeRole,
  effectiveMolBioNodeState,
  effectivePlasmidReviewBadges,
} from "../notebook-bases-metadata";
import { readCloningNoteMetadata } from "../cloning-note-metadata";
// @ts-expect-error TS5097 -- direct Node test imports use the explicit TypeScript path.
import { localDateTime } from "../util/local-date.ts";
import { SafeProcessConflictError, safeProcessFrontMatter } from "../util/frontmatter-safe";
import { notify } from "../util/notify";
import { readActivity } from "./activity-log";
import { NotebookEvidenceModal, renderEvidenceSummary, watchEvidenceFiles } from "./notebook-evidence";
import { savedReviewStanding, savedReviewStandingLabel } from "./direct-review-standing";
import { readMolBioFrontmatterRecord } from "../vault-metadata";

export interface WorkbenchDescriptionDraft {
  text: string;
  selectionStart?: number | null;
  selectionEnd?: number | null;
  hadFocus?: boolean;
}

export interface WorkbenchEntityTabContext {
  app: App;
  file: TFile | null;
  source: string;
  plasmid: Plasmid;
  onUpdated?: () => void | Promise<void>;
  unsavedDraft?: WorkbenchDescriptionDraft | null;
}

type DescriptionSourceKind = "section" | "frontmatter" | "empty";

interface WorkbenchDescriptionState {
  kind: DescriptionSourceKind;
  text: string;
  label: string;
  frontmatterKey?: "description" | "summary";
  observedMtime: number | null;
}

interface MetadataValue {
  text: string;
  missing: boolean;
  source?: string;
}

const DESCRIPTION_HEADING_RE = /^ {0,3}(#{2,4})\s+(Description|Summary)\s*#*\s*$/gim;
const ANY_HEADING_RE = /^ {0,3}(#{1,6})\s+\S.*$/gm;
const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;
const DESCRIPTION_INSERT_HEADING = "## Description";

interface WorkbenchDescriptionController {
  hasUnsavedDraft: (filePath: string | null | undefined) => boolean;
  syncPersistedContext: (ctx: WorkbenchEntityTabContext) => void;
  captureUnsavedDraft: (filePath: string | null | undefined) => WorkbenchDescriptionDraft | null;
}

const DESCRIPTION_CONTROLLERS = new WeakMap<HTMLElement, WorkbenchDescriptionController>();

export function syncMountedWorkbenchDescriptionPanel(
  panel: HTMLElement,
  ctx: WorkbenchEntityTabContext,
): boolean {
  const page = panel.querySelector<HTMLElement>(".molbio-molecular-workbench-entity-page--description");
  const controller = page ? DESCRIPTION_CONTROLLERS.get(page) : undefined;
  if (!controller || !controller.hasUnsavedDraft(ctx.file?.path)) return false;
  controller.syncPersistedContext(ctx);
  return true;
}

export function captureMountedWorkbenchDescriptionDraft(
  panel: HTMLElement,
  filePath: string | null | undefined,
): WorkbenchDescriptionDraft | null {
  const page = panel.querySelector<HTMLElement>(".molbio-molecular-workbench-entity-page--description");
  const controller = page ? DESCRIPTION_CONTROLLERS.get(page) : undefined;
  return controller?.captureUnsavedDraft(filePath) ?? null;
}

export function renderWorkbenchDescriptionMain(parent: HTMLElement, ctx: WorkbenchEntityTabContext): void {
  parent.empty();
  let currentCtx = ctx;
  let state = readDescriptionState(currentCtx);
  const page = parent.createDiv({ cls: "molbio-molecular-workbench-entity-page molbio-molecular-workbench-entity-page--description" });
  // No in-pane "Description" h3 — the active workbench tab already names this
  // section. The --description modifier scopes the flex-fill layout (the editor
  // fills the pane height like a document canvas) so it doesn't affect the
  // Metadata page, which shares the entity-page base class.

  const toolbar = page.createDiv({ cls: "molbio-molecular-workbench-description-toolbar" });
  const editorWrap = page.createDiv({ cls: "molbio-molecular-workbench-description-editor-wrap" });
  const editor = document.createElement("textarea");
  editor.className = "molbio-molecular-workbench-description-editor";
  editor.value = currentCtx.unsavedDraft ? currentCtx.unsavedDraft.text : state.text;
  editor.placeholder = "Add a description…";
  editor.setAttribute("aria-label", "Description markdown");
  editor.spellcheck = true;
  editorWrap.appendChild(editor);

  const status = page.createDiv({
    cls: "molbio-molecular-workbench-description-status",
    text: editor.value !== state.text ? "Unsaved changes" : (state.text.trim() ? "Saved" : ""),
  });

  const saveBtn = renderWorkbenchButton(toolbar, "Save", "save", () => {
    void saveDescription();
  });
  const resetBtn = renderWorkbenchButton(toolbar, "Reset", "rotate-ccw", () => {
    editor.value = state.text;
    original = state.text;
    updateDirtyState();
  });
  renderWorkbenchButton(toolbar, "Bold", "bold", () => wrapSelection(editor, "**", "**", "bold text"), true);
  renderWorkbenchButton(toolbar, "Italic", "italic", () => wrapSelection(editor, "_", "_", "italic text"), true);
  renderWorkbenchButton(toolbar, "List", "list", () => prefixSelectionLines(editor, "- "), true);
  renderWorkbenchButton(toolbar, "Link", "link", () => wrapSelection(editor, "[", "](url)", "link text"), true);

  let original = state.text;
  let saving = false;
  let submittedValue: string | null = null;
  const updateDirtyState = (): void => {
    const dirty = editor.value !== original;
    saveBtn.disabled = !dirty || saving;
    resetBtn.disabled = !dirty || saving;
    if (saving) {
      status.setText(submittedValue !== null && editor.value !== submittedValue ? "Unsaved changes" : "Saving…");
    } else {
      status.setText(dirty ? "Unsaved changes" : (editor.value.trim() ? "Saved" : ""));
    }
  };
  editor.addEventListener("input", updateDirtyState);
  editor.addEventListener("keydown", (event) => {
    if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== "s") return;
    event.preventDefault();
    if (!saveBtn.disabled) void saveDescription();
  });
  updateDirtyState();
  if (currentCtx.unsavedDraft?.hadFocus) {
    const start = currentCtx.unsavedDraft.selectionStart;
    const end = currentCtx.unsavedDraft.selectionEnd;
    editor.focus({ preventScroll: true });
    if (typeof start === "number" && typeof end === "number") {
      editor.setSelectionRange(start, end);
    }
  }

  DESCRIPTION_CONTROLLERS.set(page, {
    hasUnsavedDraft: (filePath) => {
      if (!filePath || currentCtx.file?.path !== filePath) return false;
      const dirty = editor.value !== original;
      const typedWhileSaving = saving && submittedValue !== null && editor.value !== submittedValue;
      return dirty || typedWhileSaving;
    },
    syncPersistedContext: (nextCtx) => {
      currentCtx = nextCtx;
      state = readDescriptionState(nextCtx);
      original = state.text;
      updateDirtyState();
    },
    captureUnsavedDraft: (filePath) => {
      if (!filePath || currentCtx.file?.path !== filePath) return null;
      if (editor.value === original && !(saving && submittedValue !== null && editor.value !== submittedValue)) {
        return null;
      }
      const doc = editor.ownerDocument;
      return {
        text: editor.value,
        selectionStart: editor.selectionStart,
        selectionEnd: editor.selectionEnd,
        hadFocus: doc?.activeElement === editor,
      };
    },
  });

  async function saveDescription(): Promise<void> {
    if (!currentCtx.file || saving) return;
    const submitted = editor.value;
    submittedValue = submitted;
    saving = true;
    updateDirtyState();
    try {
      await writeWorkbenchDescription(currentCtx, state, submitted);
      notify.ok("Updated description.");
      original = submitted;
      const persisted = normalizeDescriptionText(submitted.trim());
      state = {
        ...state,
        kind: state.kind === "empty" && persisted ? "section" : state.kind,
        text: persisted,
        observedMtime: currentCtx.file.stat.mtime ?? null,
      };
      await currentCtx.onUpdated?.();
    } catch (err) {
      if (err instanceof SafeProcessConflictError) {
        notify.warn("Source note changed. Refresh and retry.");
      } else {
        notify.error("Update description", err);
      }
    } finally {
      saving = false;
      submittedValue = null;
      updateDirtyState();
    }
  }
}

export function renderWorkbenchMetadataMain(parent: HTMLElement, ctx: WorkbenchEntityTabContext): (() => void) | undefined {
  parent.empty();
  const frontmatter = readFrontmatter(ctx);
  const hasFrontmatter = Object.keys(frontmatter).length > 0;
  const inferred = inferMolBioSchemaKey(frontmatter);
  const schema = getMolBioSchema(inferred === "other" && ctx.plasmid ? "plasmid" : inferred);
  const page = parent.createDiv({ cls: "molbio-molecular-workbench-entity-page" });
  // No in-pane "Metadata" h3 — the active tab already names the panel and the
  // entity identity sits in the header row above. No schema-title sub-hero
  // either: "Plasmid construct" is already shown in the Record type fact below
  // and as the Record fields card.

  renderRegistrationBanner(page, ctx, frontmatter, hasFrontmatter);

  renderMetadataOverview(page, ctx, frontmatter, schema);
  renderAliasesSection(page, ctx, frontmatter);
  const stopEvidence = renderSchemaFieldsSection(page, ctx, frontmatter, schema);
  renderProvenanceSection(page, ctx, frontmatter);
  renderFeatureTypeSection(page, summaryFeatures(ctx.plasmid));
  renderCustomFrontmatterSection(page, frontmatter, schema);
  return stopEvidence;
}

function readDescriptionState(ctx: WorkbenchEntityTabContext): WorkbenchDescriptionState {
  const section = findDescriptionSection(ctx.source);
  if (section) {
    return {
      kind: "section",
      text: normalizeDescriptionText(section.normalized.slice(section.contentStart, section.end)),
      label: "Markdown section",
      observedMtime: ctx.file?.stat.mtime ?? null,
    };
  }
  const frontmatter = readFrontmatter(ctx);
  const description = stringValue(frontmatter.description);
  if (description) {
    return {
      kind: "frontmatter",
      text: description,
      label: "Frontmatter description",
      frontmatterKey: "description",
      observedMtime: ctx.file?.stat.mtime ?? null,
    };
  }
  const summary = stringValue(frontmatter.summary);
  if (summary) {
    return {
      kind: "frontmatter",
      text: summary,
      label: "Frontmatter summary",
      frontmatterKey: "summary",
      observedMtime: ctx.file?.stat.mtime ?? null,
    };
  }
  return {
    kind: "empty",
    text: "",
    label: "Markdown section",
    observedMtime: ctx.file?.stat.mtime ?? null,
  };
}

async function writeWorkbenchDescription(
  ctx: WorkbenchEntityTabContext,
  state: WorkbenchDescriptionState,
  nextRaw: string,
): Promise<void> {
  if (!ctx.file) throw new Error("No source note is open.");
  const next = nextRaw.trimEnd();
  if (state.kind === "frontmatter" && state.frontmatterKey) {
    await safeProcessFrontMatter(ctx.app, ctx.file, (fm) => {
      if (next.trim()) {
        fm[state.frontmatterKey!] = next.trim();
      } else {
        delete fm[state.frontmatterKey!];
      }
    }, state.observedMtime == null ? undefined : { expectedMtime: state.observedMtime });
    return;
  }
  if (state.observedMtime != null && ctx.file.stat.mtime !== state.observedMtime) {
    throw new SafeProcessConflictError(ctx.file, state.observedMtime, ctx.file.stat.mtime);
  }
  await ctx.app.vault.process(ctx.file, (source) => upsertDescriptionSection(source, next));
}

function renderMetadataOverview(
  parent: HTMLElement,
  ctx: WorkbenchEntityTabContext,
  frontmatter: Record<string, unknown>,
  schema: MolBioObjectSchema,
): void {
  const overview = parent.createDiv({ cls: "molbio-molecular-workbench-metadata-overview" });
  renderFact(overview, "Name", value(ctx.plasmid.name));
  renderFact(overview, "Source file", value(ctx.file?.path ?? null));
  // Length / Topology / Sequence / Features are not repeated in this overview:
  // they already appear in the always-visible header chip-row AND the
  // Inspector rail, and repeating them would show "2,686 bp" 4–5× on one tab
  // (Length and Sequence would even render the identical number under two labels).
  // The overview leads with identity + provenance; the structural facts
  // live in the chip-row / Inspector, and the machine keys (molbio-length,
  // molbio-topology, …) remain in the Record fields table below.
  renderFact(overview, "Record type", value(schema.key === "plasmid" ? "Plasmid" : schema.title, hasSchemaSignal(frontmatter) ? undefined : "inferred"));
  renderVerificationFact(overview, ctx, frontmatter);
  // "Created" lives in the Provenance card (alongside Modified/Imported), so the
  // summary stays pure identity.
  // "Authors" also lives in the Provenance card (renderProvenanceSection), so the
  // hero stays pure identity and an unset entity doesn't surface a low-value
  // "Authors not set" in the most prominent strip.
}

function renderAliasesSection(
  parent: HTMLElement,
  ctx: WorkbenchEntityTabContext,
  frontmatter: Record<string, unknown>,
): void {
  const section = createMetadataSection(parent, "Aliases");
  const observedMtime = ctx.file?.stat.mtime ?? null;
  const list = section.body.createDiv({ cls: "molbio-molecular-workbench-alias-list" });
  const inputRow = section.body.createDiv({ cls: "molbio-molecular-workbench-alias-row" });
  const input = document.createElement("input");
  input.type = "text";
  input.className = "molbio-molecular-workbench-alias-input";
  input.placeholder = "Add alias";
  input.setAttribute("aria-label", "Add alias");
  inputRow.appendChild(input);
  const addBtn = renderWorkbenchButton(inputRow, "Add", "plus", () => addAlias());
  const saveRow = section.body.createDiv({ cls: "molbio-molecular-workbench-alias-actions" });
  const saveBtn = renderWorkbenchButton(saveRow, "Save aliases", "save", () => {
    void saveAliases();
  });
  const resetBtn = renderWorkbenchButton(saveRow, "Reset", "rotate-ccw", () => {
    aliases = [...initialAliases];
    input.value = "";
    renderAliasList();
  });

  let initialAliases = stringList(firstValue(frontmatter, ["aliases", "alias"]));
  let aliases = [...initialAliases];
  let saving = false;

  input.addEventListener("keydown", (event) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    addAlias();
  });
  renderAliasList();

  function addAlias(): void {
    const next = input.value.trim();
    if (!next) return;
    if (!aliases.includes(next)) aliases.push(next);
    input.value = "";
    renderAliasList();
  }

  function renderAliasList(): void {
    list.empty();
    if (aliases.length === 0) {
      list.createDiv({
        cls: "molbio-molecular-workbench-metadata-empty",
        text: "No aliases.",
      });
    } else {
      for (const alias of aliases) {
        const pill = list.createDiv({ cls: "molbio-molecular-workbench-alias-pill" });
        pill.createSpan({ text: alias });
        const remove = pill.createEl("button", {
          cls: "molbio-molecular-workbench-alias-remove",
          attr: { type: "button", "aria-label": `Remove ${alias}` },
        });
        setIcon(remove, "x");
        remove.addEventListener("click", () => {
          aliases = aliases.filter((item) => item !== alias);
          renderAliasList();
        });
      }
    }
    const dirty = aliases.join("\n") !== initialAliases.join("\n");
    // Only surface Save/Reset when there's an actual pending change. Always-on
    // muted Save/Reset over an empty "No aliases." card would read as ambiguous
    // unsaved-state chrome; hide the action row until dirty.
    saveRow.style.display = dirty ? "" : "none";
    saveBtn.disabled = !dirty || saving || !ctx.file;
    resetBtn.disabled = !dirty || saving;
    addBtn.disabled = saving || !ctx.file;
    input.disabled = saving || !ctx.file;
  }

  async function saveAliases(): Promise<void> {
    if (!ctx.file || saving) return;
    saving = true;
    renderAliasList();
    try {
      await safeProcessFrontMatter(ctx.app, ctx.file, (fm) => {
        if (aliases.length > 0) {
          fm.aliases = aliases;
        } else {
          delete fm.aliases;
        }
      }, observedMtime == null ? undefined : { expectedMtime: observedMtime });
      notify.ok("Updated aliases.");
      initialAliases = [...aliases];
      await ctx.onUpdated?.();
      saving = false;
      renderAliasList();
    } catch (err) {
      if (err instanceof SafeProcessConflictError) {
        notify.warn("Source note changed. Refresh and retry.");
      } else {
        notify.error("Update aliases", err);
      }
      saving = false;
      renderAliasList();
    }
  }
}

function renderSchemaFieldsSection(
  parent: HTMLElement,
  ctx: WorkbenchEntityTabContext,
  frontmatter: Record<string, unknown>,
  schema: MolBioObjectSchema,
): (() => void) | undefined {
  const section = createMetadataSection(parent, "Record fields");
  // The full schema-field table is mostly "not set" rows, a developer-debug
  // surface that would dominate the Metadata tab. Keep it reachable but tuck it
  // behind a collapsed disclosure so the calmer sections lead.
  const details = section.body.createEl("details", {
    cls: "molbio-molecular-workbench-metadata-raw",
  });
  details.createEl("summary", { text: "Show all fields" });
  const table = details.createDiv({ cls: "molbio-molecular-workbench-metadata-table" });
  table.createDiv({ cls: "molbio-molecular-workbench-metadata-th", text: "Field" });
  table.createDiv({ cls: "molbio-molecular-workbench-metadata-th", text: "Value" });
  const storedMetadata = readCloningNoteMetadata(ctx.source, frontmatter);
  const identity: Array<[string, MetadataValue]> = [
    ["Record ID", value(firstValue(frontmatter, ["molbio_id", "molbio-id", "id"]))],
    ["Record format", value(schema.version)],
  ];
  for (const [label, item] of identity) {
    table.createDiv({ cls: "molbio-molecular-workbench-metadata-field", text: label });
    renderMetadataValueCell(table, item);
  }
  for (const field of schema.fields) {
    const fieldCell = table.createDiv({ cls: "molbio-molecular-workbench-metadata-field" });
    // Render schema keys in the house hyphen style (molbio_id →
    // molbio-id) so the table reads consistently; the stored key is unchanged.
    fieldCell.createSpan({ text: field.key.replace(/_/g, "-") });
    const badgeText = field.required ? "required" : field.recommended ? "recommended" : "";
    if (badgeText) fieldCell.createSpan({ cls: "molbio-molecular-workbench-field-badge", text: badgeText });
    const metaValue = schemaFieldValue(field, storedMetadata, ctx.plasmid);
    renderMetadataValueCell(table, metaValue);
  }
  return renderDerivedMetadataRows(table, ctx, storedMetadata);
}

function metadataReviewStanding(ctx: WorkbenchEntityTabContext, frontmatter: Record<string, unknown>) {
  const properties = parseSourceFrontmatter(ctx.source).frontmatter ?? frontmatter;
  const review = readMolBioFrontmatterRecord(properties).verification;
  if (review && review.status !== "unverified") return savedReviewStanding(review, ctx.plasmid);
  const status = effectiveDirectVerification(properties);
  if (status === "verified" || status === "warning") return "evidence-unchecked";
}

function renderDerivedMetadataRows(
  table: HTMLElement,
  ctx: WorkbenchEntityTabContext,
  frontmatter: Record<string, unknown>,
): (() => void) | undefined {
  const hasSequence = Boolean(ctx.plasmid.sequence);
  const standing = metadataReviewStanding(ctx, frontmatter);
  const verification = standing ? "unverified" : effectiveDirectVerification(frontmatter);
  const badges = effectivePlasmidReviewBadges(frontmatter, {
    hasSequence,
    verificationStatus: verification,
    featureCount: plasmidFeatureCount(ctx.plasmid),
  });
  const activity = ctx.file ? readActivity(ctx.app, ctx.file, {
    sourceFrontmatter: frontmatter,
    sourceText: ctx.source,
  }) : [];
  const latestActivity = activity.reduce<string | null>((latest, entry) =>
    latest == null || entry.time > latest ? entry.time : latest, null);
  const rawActivityCount = Object.prototype.hasOwnProperty.call(frontmatter, "molbio-activity-count")
    ? frontmatter["molbio-activity-count"]
    : frontmatter.activity_count;
  const activityCount = typeof rawActivityCount === "number" && Number.isFinite(rawActivityCount)
    ? rawActivityCount
    : activity.length;
  const lastActivityIso = Object.prototype.hasOwnProperty.call(frontmatter, "molbio-last-activity")
    ? stringValue(frontmatter["molbio-last-activity"])
    : latestActivity ?? "";
  const lastActivityDate = lastActivityIso ? new Date(lastActivityIso) : null;
  const lastActivity = lastActivityDate && Number.isFinite(lastActivityDate.getTime())
    ? localDateTime(lastActivityDate)
    : lastActivityIso;
  const lineageDepth = workbenchLineageDepth(ctx, frontmatter);
  const rows: Array<[string, string]> = [
    ["Calculated role", effectiveMolBioNodeRole(frontmatter, "plasmid") || "None"],
    ["Calculated state", standing ? savedReviewStandingLabel(standing) : effectiveMolBioNodeState(frontmatter, { hasSequence, verificationStatus: verification }) || "None"],
    ["Calculated review badges", badges.length ? badges.join(", ") : "None"],
    ["Calculated lineage depth", lineageDepth == null ? "Unknown or cyclic" : String(lineageDepth)],
    ["Calculated activity", `${activityCount} ${activityCount === 1 ? "entry" : "entries"}${lastActivity ? ` · latest ${lastActivity}` : ""}`],
  ];
  for (const [label, text] of rows) {
    table.createDiv({ cls: "molbio-molecular-workbench-metadata-field", text: label });
    renderMetadataValueCell(table, value(text, "calculated at runtime"));
  }
  const file = ctx.file;
  if (!file) return;
  table.createDiv({ cls: "molbio-molecular-workbench-metadata-field", text: "Evidence" });
  const cell = table.createDiv({ cls: "molbio-molecular-workbench-metadata-value" });
  const summary = cell.createSpan();
  const notes = [{ path: file.path, frontmatter, content: ctx.source }];
  const refresh = () => renderEvidenceSummary(summary, ctx.app, notes);
  refresh();
  const button = cell.createEl("button", { text: "Evidence details", attr: { type: "button" } });
  button.addEventListener("click", () => new NotebookEvidenceModal(ctx.app, [file]).open());
  return watchEvidenceFiles(ctx.app, () => notes, refresh);
}

function workbenchLineageDepth(
  ctx: WorkbenchEntityTabContext,
  frontmatter: Record<string, unknown>,
): number | null {
  const explicit = frontmatter["molbio-lineage-depth"];
  if (typeof explicit === "number" && Number.isFinite(explicit)) return explicit;
  if (!ctx.file) return null;
  const nodes = new Map<string, { path: string; parentPaths: string[] }>();
  const visit = (path: string, fm: Record<string, unknown>, depth: number): void => {
    if (nodes.has(path) || depth > 128) return;
    const targets = [
      ...stringList(fm["molbio-parent-notes"]),
      ...stringList(fm["molbio-derived-from"]),
      ...stringList(fm.parents),
      ...stringList(fm.parent),
    ].map((raw) => raw.replace(/^\[\[/, "").replace(/\]\]$/, "").split("|")[0].trim())
      .filter((target, index, all) => target && all.indexOf(target) === index);
    const parentPaths: string[] = [];
    const node = { path, parentPaths };
    nodes.set(path, node);
    for (const target of targets) {
      const parent = ctx.app.metadataCache.getFirstLinkpathDest(target, path);
      const parentPath = parent?.path ?? target;
      parentPaths.push(parentPath);
      if (parent) {
        const parentFm = ctx.app.metadataCache.getFileCache(parent)?.frontmatter;
        visit(parent.path, isRecord(parentFm) ? parentFm : {}, depth + 1);
      }
    }
  };
  visit(ctx.file.path, frontmatter, 0);
  return computeMolBioLineageDepths([...nodes.values()]).get(ctx.file.path) ?? null;
}

function renderProvenanceSection(
  parent: HTMLElement,
  ctx: WorkbenchEntityTabContext,
  frontmatter: Record<string, unknown>,
): void {
  const candidates: Array<[string, MetadataValue]> = [
    ["Authors", value(stringList(firstValue(frontmatter, ["authors", "author", "creator", "createdBy", "created-by"])).join(", "))],
    ["Source", value(firstValue(frontmatter, ["source", "molbio-source-note", "source_note", "source-note"]))],
    ["Operation", value(firstValue(frontmatter, ["molbio-operation", "operation", "operationName"]))],
    ["Derived from", value(firstValue(frontmatter, ["molbio-derived-from", "derived-from", "source-plasmid"]))],
    ["Parents", value(stringList(firstValue(frontmatter, ["molbio-parent-notes", "parents", "parent"])).join(", "))],
    ["Provenance note", value(firstValue(frontmatter, ["molbio-provenance-note", "provenance-note"]))],
    ["Created", value(firstValue(frontmatter, ["created", "createdAt", "created-at"]))],
    ["Imported", value(firstValue(frontmatter, ["imported", "importedAt", "imported-at"]))],
    // Render Modified in ISO (sv-SE locale) so it matches the ISO "Created" date
    // in the same card, and use toLocaleDateString (date-only YYYY-MM-DD) so
    // Modified matches Created's date-only format exactly. (Created is a
    // frontmatter date with no time, so date-only is the only match.)
    ["Modified", value(ctx.file ? new Date(ctx.file.stat.mtime).toLocaleDateString("sv-SE") : null, "file stat")],
  ];
  const rows = candidates.filter(([, item]) => !item.missing);

  const section = createMetadataSection(parent, "Provenance");
  if (rows.length === 0) {
    section.body.createDiv({ cls: "molbio-molecular-workbench-metadata-empty", text: "No author or provenance fields." });
    return;
  }
  const grid = section.body.createDiv({ cls: "molbio-molecular-workbench-meta-grid" });
  for (const [label, item] of rows) {
    const row = grid.createDiv({ cls: "molbio-molecular-workbench-meta-row" });
    row.createSpan({ cls: "molbio-molecular-workbench-meta-label", text: label });
    const shown = label === "Source" || label === "Operation" ? plainProvenanceName(item.text) : item.text;
    const valueEl = row.createSpan({ cls: "molbio-molecular-workbench-meta-value", text: shown });
    if (item.source) {
      const fullText = `${item.text} (${item.source})`;
      valueEl.setAttribute("aria-label", fullText);
      valueEl.dataset.fullText = fullText;
    }
  }
}

/** `molbio-sample-plasmid` is a stored key: show "Sample plasmid". Any other value is the person's own words. */
function plainProvenanceName(text: string): string {
  const key = /^molbio-([a-z0-9]+(?:-[a-z0-9]+)*)$/.exec(text)?.[1];
  if (!key) return text;
  const words = key.replace(/-/g, " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function renderFeatureTypeSection(parent: HTMLElement, features: Feature[]): void {
  const section = createMetadataSection(parent, "Feature types");
  const counts = featureTypeCounts(features);
  const list = section.body.createDiv({ cls: "molbio-molecular-workbench-type-list" });
  if (counts.length === 0) {
    list.createDiv({ cls: "molbio-molecular-workbench-metadata-empty", text: "No feature types." });
    return;
  }
  for (const [type, count] of counts) {
    const row = list.createDiv({ cls: "molbio-molecular-workbench-type-row" });
    row.createSpan({ text: formatFeatureTypeLabel(type) });
    row.createSpan({ text: count.toLocaleString() });
  }
}

function renderCustomFrontmatterSection(
  parent: HTMLElement,
  frontmatter: Record<string, unknown>,
  schema: MolBioObjectSchema,
): void {
  const known = new Set<string>([
    "aliases",
    "alias",
    ...schema.fields.flatMap((field) => [field.key, ...(field.aliases ?? [])]),
    // Shown above (Name, Provenance, Verification) or only Obsidian's own
    // styling and index flags: listing them again repeats a value.
    ...SHOWN_ELSEWHERE_KEYS,
  ]);
  const rows = Object.entries(frontmatter)
    .filter(([key]) => !known.has(key))
    .sort(([a], [b]) => a.localeCompare(b));
  const section = createMetadataSection(parent, "Other properties");
  if (rows.length === 0) {
    section.body.createDiv({ cls: "molbio-molecular-workbench-metadata-empty", text: "No other properties." });
    return;
  }
  const table = section.body.createDiv({ cls: "molbio-molecular-workbench-metadata-table" });
  table.createDiv({ cls: "molbio-molecular-workbench-metadata-th", text: "Field" });
  table.createDiv({ cls: "molbio-molecular-workbench-metadata-th", text: "Value" });
  for (const [key, raw] of rows) {
    table.createDiv({ cls: "molbio-molecular-workbench-metadata-field", text: key });
    renderMetadataValueCell(table, value(raw));
  }
}

const SHOWN_ELSEWHERE_KEYS = [
  "name", "cssclasses", "cssclass", "has-sequence", "molbio-has-sequence",
  "created", "createdAt", "created-at", "imported", "importedAt", "imported-at",
  "molbio-verification-status", "verification-status", "molbio-status",
  "molbio-verification-at", "molbio-verification-trace",
] as const;

function renderFact(parent: HTMLElement, label: string, item: MetadataValue): void {
  const fact = parent.createDiv({ cls: `molbio-molecular-workbench-metadata-fact${item.missing ? " is-missing" : ""}` });
  fact.createSpan({ cls: "molbio-molecular-workbench-metadata-fact-label", text: label });
  const valueEl = fact.createSpan({ cls: "molbio-molecular-workbench-metadata-fact-value", text: item.text });
  valueEl.dataset.fullText = item.text;
  valueEl.setAttribute("aria-label", `${label}: ${item.text}`);
  if (item.source) fact.createSpan({ cls: "molbio-molecular-workbench-metadata-fact-source", text: item.source });
}

function renderMetadataValueCell(parent: HTMLElement, item: MetadataValue): void {
  const cell = parent.createDiv({
    cls: `molbio-molecular-workbench-metadata-value${item.missing ? " is-missing" : ""}${item.source ? " is-derived" : ""}`,
  });
  const valueEl = cell.createSpan({ text: item.text });
  valueEl.dataset.fullText = item.text;
  valueEl.setAttribute("aria-label", item.text);
  if (item.source) cell.createSpan({ cls: "molbio-molecular-workbench-metadata-value-source", text: item.source });
}

function createMetadataSection(
  parent: HTMLElement,
  title: string,
): { section: HTMLElement; body: HTMLElement } {
  const section = parent.createDiv({ cls: "molbio-molecular-workbench-metadata-section" });
  const header = section.createDiv({ cls: "molbio-molecular-workbench-metadata-section-header" });
  header.createEl("h4", { text: title });
  const body = section.createDiv({ cls: "molbio-molecular-workbench-metadata-section-body" });
  return { section, body };
}

/** The source-derived properties retain the saved verdict, time and trace. */
function renderVerificationFact(parent: HTMLElement, ctx: WorkbenchEntityTabContext, frontmatter: Record<string, unknown>): void {
  const status = effectiveDirectVerification(frontmatter);
  if (status !== "verified" && status !== "warning") {
    // One line under the label, as in the other cells; how to verify is in its hover text.
    renderFact(parent, "Verification", value("Not verified"));
    const valueEl = parent.lastElementChild?.querySelector(".molbio-molecular-workbench-metadata-fact-value");
    valueEl?.setAttribute("aria-label", "Verification: Not verified. To verify, save a Sanger or MSA review or attach an evidence note.");
    return;
  }
  const iso = stringValue(frontmatter["molbio-verification-at"]);
  const at = iso ? new Date(iso) : null;
  const detail = [
    at && Number.isFinite(at.getTime()) ? localDateTime(at) : iso,
    stringValue(frontmatter["molbio-verification-trace"]).split("/").pop(),
  ].filter(Boolean).join(" · ");
  const standing = metadataReviewStanding(ctx, frontmatter);
  renderFact(parent, "Verification", value(standing ? savedReviewStandingLabel(standing) : status === "verified" ? "Verified" : "Warning",
    standing ? [`Saved: ${status}`, detail].filter(Boolean).join(" · ") : detail || undefined));
}

/**
 * Registration call-to-action banner at the top of the Metadata tab: a note
 * with no properties, or with no record type, offers one-click registration.
 * Verification has its own cell in the summary, so a registered note shows no banner.
 */
function renderRegistrationBanner(
  parent: HTMLElement,
  ctx: WorkbenchEntityTabContext,
  frontmatter: Record<string, unknown>,
  hasFrontmatter: boolean,
): void {
  if (hasFrontmatter && hasSchemaSignal(frontmatter)) return;
  const banner = parent.createDiv({ cls: "molbio-molecular-workbench-metadata-banner is-warn" });
  setIcon(banner.createSpan({ cls: "molbio-molecular-workbench-metadata-banner-icon" }), "alert-triangle");
  const body = banner.createDiv({ cls: "molbio-molecular-workbench-metadata-banner-body" });
  body.createSpan({ cls: "molbio-molecular-workbench-metadata-banner-title", text: hasFrontmatter ? "No record type set" : "Not registered" });
  body.createSpan({
    cls: "molbio-molecular-workbench-metadata-banner-hint",
    text: hasFrontmatter
      ? "Register this note so the Notebook and Library list it by kind. Registering adds the missing properties and keeps the ones you have."
      : "Register this note so the Notebook and Library list it by kind. Registering adds properties only; the sequence and text stay as they are.",
  });
  if (ctx.file) renderRegistrationAction(body, ctx, frontmatter);
}

/**
 * Record kinds a sequence-backed Workbench note can be registered as. Each is a
 * schema in molbio-schema-registry; research kinds follow the app's research
 * records (`molbio-kind: other` plus `molbio-research-kind`).
 */
export const WORKBENCH_REGISTRATION_KINDS = ["plasmid", "part", "result", "sample", "material", "experiment"] as const;
export type WorkbenchRegistrationKind = typeof WORKBENCH_REGISTRATION_KINDS[number];

const REGISTRATION_NOUN: Record<WorkbenchRegistrationKind, string> = {
  plasmid: "plasmid",
  part: "sequence part",
  result: "result",
  sample: "sample",
  material: "material",
  experiment: "experiment",
};

export function workbenchRegistrationLabel(kind: WorkbenchRegistrationKind): string {
  return `Register as ${REGISTRATION_NOUN[kind]}`;
}

/** Default choice: the kind the existing properties already suggest, else plasmid. */
export function defaultWorkbenchRegistrationKind(frontmatter: Record<string, unknown>): WorkbenchRegistrationKind {
  const inferred = inferMolBioSchemaKey(frontmatter);
  return (WORKBENCH_REGISTRATION_KINDS as readonly string[]).includes(inferred)
    ? inferred as WorkbenchRegistrationKind
    : "plasmid";
}

/**
 * Canonical registration patch, applied to the parsed frontmatter inside the
 * source transaction. Adds only missing keys and never rewrites a value the
 * note already has. Returns the keys it added.
 */
export function applyWorkbenchRegistration(
  frontmatter: Record<string, unknown>,
  kind: WorkbenchRegistrationKind,
  opts: { path: string; plasmidId?: string | null },
): string[] {
  const schema = getMolBioSchema(kind);
  const added: string[] = [];
  const absent = (key: string): boolean => {
    const value = frontmatter[key];
    return value === undefined || value === null || (typeof value === "string" && value.trim() === "");
  };
  const setIfAbsent = (key: string, next: unknown): void => {
    if (!absent(key)) return;
    frontmatter[key] = next;
    added.push(key);
  };
  setIfAbsent("molbio-kind", schema.notebookKind);
  if (schema.researchKind) setIfAbsent("molbio-research-kind", schema.researchKind);
  setIfAbsent("molbio-schema-version", schema.version);
  if (absent("molbio_id") && absent("molbio-id")) {
    const plasmidId = opts.plasmidId?.trim();
    setIfAbsent("molbio_id", kind === "plasmid"
      ? plasmidId || createMolBioId("mbp")
      : stableMolBioObjectId(kind, opts.path));
  }
  return added;
}

/** Write the registration through the revision-checked frontmatter writer. */
export async function registerWorkbenchNote(
  ctx: Pick<WorkbenchEntityTabContext, "app" | "file" | "plasmid">,
  kind: WorkbenchRegistrationKind,
  expectedMtime: number | null,
): Promise<string[]> {
  if (!ctx.file) throw new Error("No source note is open.");
  const path = ctx.file.path;
  let added: string[] = [];
  await safeProcessFrontMatter(ctx.app, ctx.file, (fm) => {
    added = applyWorkbenchRegistration(fm, kind, { path, plasmidId: ctx.plasmid?.id ?? null });
  }, expectedMtime == null ? undefined : { expectedMtime });
  return added;
}

function renderRegistrationAction(
  parent: HTMLElement,
  ctx: WorkbenchEntityTabContext,
  frontmatter: Record<string, unknown>,
): void {
  const observedMtime = ctx.file?.stat.mtime ?? null;
  const row = parent.createDiv({ cls: "molbio-molecular-workbench-metadata-register" });
  const select = row.createEl("select", {
    cls: "dropdown molbio-molecular-workbench-metadata-register-kind",
    attr: { "aria-label": "Record kind" },
  });
  for (const kind of WORKBENCH_REGISTRATION_KINDS) {
    const option = select.createEl("option", { text: getMolBioSchema(kind).title });
    option.value = kind;
  }
  select.value = defaultWorkbenchRegistrationKind(frontmatter);
  const button = row.createEl("button", {
    cls: "mod-cta molbio-molecular-workbench-metadata-register-button",
    attr: { type: "button" },
  });
  const status = row.createSpan({
    cls: "molbio-molecular-workbench-metadata-register-status",
    attr: { role: "status", "aria-live": "polite" },
  });
  const selectedKind = (): WorkbenchRegistrationKind => select.value as WorkbenchRegistrationKind;
  const syncLabel = (): void => button.setText(workbenchRegistrationLabel(selectedKind()));
  syncLabel();
  select.addEventListener("change", syncLabel);
  let saving = false;
  button.addEventListener("click", (event) => {
    event.stopPropagation();
    if (saving) return;
    void register();
  });

  async function register(): Promise<void> {
    const kind = selectedKind();
    saving = true;
    select.disabled = true;
    button.disabled = true;
    status.setText("Registering…");
    try {
      await registerWorkbenchNote(ctx, kind, observedMtime);
      status.setText(`Registered as ${REGISTRATION_NOUN[kind]}.`);
      notify.ok(`Registered as ${REGISTRATION_NOUN[kind]}.`);
      await ctx.onUpdated?.();
    } catch (err) {
      saving = false;
      select.disabled = false;
      button.disabled = false;
      status.setText("");
      if (err instanceof SafeProcessConflictError) {
        notify.warn("Source note changed. Refresh and retry.");
      } else {
        notify.error("Register note", err);
      }
    }
  }
}

function renderWorkbenchButton(
  parent: HTMLElement,
  label: string,
  iconName: string,
  onClick: () => void,
  iconOnly = false,
): HTMLButtonElement {
  const button = parent.createEl("button", {
    cls: `molbio-molecular-workbench-button${iconOnly ? " molbio-molecular-workbench-button--icon-only" : ""}`,
    attr: { type: "button", "aria-label": label },
  });
  setIcon(button.createSpan({ cls: "molbio-molecular-workbench-button-icon" }), iconName);
  // Always render the label span. The icon-only CSS hides `> span:last-child`
  // to drop the visible label; if we skip creating it for icon-only buttons the
  // icon span itself becomes `:last-child` and gets `display:none` — rendering a
  // blank 0×0 glyph (the Bold/Italic/List/Link toolbar buttons). With the label span
  // always present, the icon shows and the (redundant-with-aria-label) text hides.
  button.createSpan({ text: label });
  button.addEventListener("click", (event) => {
    event.stopPropagation();
    onClick();
  });
  return button;
}

function schemaFieldValue(
  field: MolBioSchemaField,
  frontmatter: Record<string, unknown>,
  plasmid: Plasmid,
): MetadataValue {
  const raw = field.key === "molbio-verification-status" && directVerificationNeedsReview(frontmatter)
    ? "warning" : firstValue(frontmatter, [field.key, ...(field.aliases ?? [])]);
  if (raw !== undefined) {
    if (field.key === "molbio-feature-types") {
      const labels = stringList(raw).map(formatFeatureTypeLabel);
      if (labels.length > 0) return value(labels.join(", "), "frontmatter");
    }
    return value(raw, "frontmatter");
  }
  switch (field.key) {
    case "molbio-length":
    case "length":
      return value(plasmid.length.toLocaleString(), "plasmid block");
    case "molbio-topology":
    case "topology":
      return value(plasmid.topology, "plasmid block");
    case "molbio-has-sequence":
      return value(Boolean(plasmid.sequence), "plasmid block");
    case "molbio-feature-types":
      return value(
        featureTypeCounts(summaryFeatures(plasmid)).map(([type]) => formatFeatureTypeLabel(type)).join(", "),
        "plasmid block",
      );
    case "molbio-features":
      return value(plasmidFeatureCount(plasmid), "plasmid block");
    default:
      return missingValue();
  }
}

function value(raw: unknown, source?: string): MetadataValue {
  const text = formatMetadataValue(raw);
  return text ? { text, missing: false, source } : missingValue();
}

function missingValue(): MetadataValue {
  return { text: "not set", missing: true };
}

/**
 * Frontmatter for this render. ctx.source is the note as just read, while the
 * metadata cache reparses after the modify event that refreshed the Workbench;
 * prefer the source so a write made here (registration, aliases) shows at once.
 */
function readFrontmatter(ctx: WorkbenchEntityTabContext): Record<string, unknown> {
  const fromSource = parseSourceFrontmatter(ctx.source);
  if (fromSource.present && isRecord(fromSource.frontmatter)) return fromSource.frontmatter;
  if (!fromSource.present) return {};
  const cached = ctx.file
    ? ctx.app.metadataCache.getFileCache(ctx.file)?.frontmatter
    : null;
  if (isRecord(cached)) return cached;
  const match = ctx.source.match(FRONTMATTER_RE);
  if (!match) return {};
  try {
    const parsed = parseYaml(match[1]);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function hasSchemaSignal(frontmatter: Record<string, unknown>): boolean {
  return [
    "molbio-kind",
    "molbio-research-kind",
    "molbio-schema-version",
    "molbio-object-kind",
    "molbio-length",
    "molbio-topology",
    "type",
    "kind",
  ].some((key) => frontmatter[key] !== undefined);
}

function findDescriptionSection(markdown: string): {
  normalized: string;
  start: number;
  headingEnd: number;
  contentStart: number;
  end: number;
  level: number;
} | null {
  const normalized = normalizeNewlines(markdown);
  DESCRIPTION_HEADING_RE.lastIndex = 0;
  const match = DESCRIPTION_HEADING_RE.exec(normalized);
  if (!match) return null;
  const level = match[1].length;
  const start = match.index;
  const headingEnd = match.index + match[0].length;
  const contentStart = normalized[headingEnd] === "\n" ? headingEnd + 1 : headingEnd;
  let end = normalized.length;
  ANY_HEADING_RE.lastIndex = contentStart;
  let next: RegExpExecArray | null;
  while ((next = ANY_HEADING_RE.exec(normalized)) !== null) {
    if (next.index <= start) continue;
    if (next[1].length <= level) {
      end = next.index;
      break;
    }
  }
  return { normalized, start, headingEnd, contentStart, end, level };
}

function upsertDescriptionSection(markdown: string, nextRaw: string): string {
  const newline = markdown.includes("\r\n") ? "\r\n" : "\n";
  const source = normalizeNewlines(markdown);
  const next = nextRaw.trim();
  const existing = findDescriptionSection(source);
  if (existing) {
    if (!next) {
      const before = source.slice(0, existing.start).replace(/[ \t]*\n{0,2}$/, "\n\n");
      const after = source.slice(existing.end).replace(/^\n{0,2}/, "");
      return restoreNewlines(`${before}${after}`.replace(/\n{3,}/g, "\n\n").trimEnd() + "\n", newline);
    }
    const heading = source.slice(existing.start, existing.headingEnd).trim() || DESCRIPTION_INSERT_HEADING;
    const replacement = `${heading}\n\n${next}\n\n`;
    return restoreNewlines(`${source.slice(0, existing.start)}${replacement}${source.slice(existing.end).replace(/^\n{0,2}/, "")}`.trimEnd() + "\n", newline);
  }
  if (!next) return markdown;
  const insertAt = descriptionInsertIndex(source);
  const before = source.slice(0, insertAt).replace(/[ \t\n]*$/, "\n\n");
  const after = source.slice(insertAt).replace(/^\n*/, "");
  const inserted = `${before}${DESCRIPTION_INSERT_HEADING}\n\n${next}\n\n${after}`.trimEnd() + "\n";
  return restoreNewlines(inserted, newline);
}

function descriptionInsertIndex(markdown: string): number {
  const fm = markdown.match(FRONTMATTER_RE);
  const bodyStart = fm ? fm[0].length : 0;
  const body = markdown.slice(bodyStart);
  const h1 = /^#\s+\S.*$/m.exec(body);
  if (!h1) return bodyStart;
  let index = bodyStart + h1.index + h1[0].length;
  while (markdown[index] === "\n") index++;
  return index;
}

function normalizeDescriptionText(value: string): string {
  return normalizeNewlines(value)
    .replace(/^\n+|\n+$/g, "")
    .trimEnd();
}

function normalizeNewlines(value: string): string {
  return value.replace(/\r\n/g, "\n");
}

function restoreNewlines(value: string, newline: string): string {
  return newline === "\n" ? value : value.replace(/\n/g, newline);
}

function firstValue(frontmatter: Record<string, unknown>, keys: readonly string[]): unknown {
  for (const key of keys) {
    const valueForKey = frontmatter[key];
    if (valueForKey !== undefined && valueForKey !== null && formatMetadataValue(valueForKey)) {
      return valueForKey;
    }
  }
  return undefined;
}

function formatMetadataValue(raw: unknown): string {
  if (raw == null) return "";
  if (typeof raw === "string") return raw.trim();
  if (typeof raw === "number" && Number.isFinite(raw)) return raw.toLocaleString();
  if (typeof raw === "boolean") return raw ? "yes" : "no";
  if (Array.isArray(raw)) {
    return raw
      .map((item) => formatMetadataValue(item))
      .filter((item) => item.length > 0)
      .join(", ");
  }
  if (isRecord(raw)) return JSON.stringify(raw);
  return String(raw).trim();
}

function stringValue(raw: unknown): string {
  return typeof raw === "string" ? raw.trim() : "";
}

function stringList(raw: unknown): string[] {
  if (raw == null) return [];
  if (Array.isArray(raw)) {
    return raw
      .flatMap((item) => stringList(item))
      .filter((item, index, items) => item && items.indexOf(item) === index);
  }
  if (typeof raw === "string") {
    return raw
      .split(/\n|,/)
      .map((item) => item.trim())
      .filter(Boolean);
  }
  return [];
}

/** Annotations the metadata summarizes; the whole-record GenBank source is record metadata. */
function summaryFeatures(plasmid: Plasmid): Feature[] {
  return plasmid.features.filter((feature) => !isWholeRecordSourceFeature(feature, plasmid.length, plasmid.topology));
}

function featureTypeCounts(features: Feature[]): Array<[string, number]> {
  const counts = new Map<string, number>();
  for (const feature of features) {
    counts.set(feature.type, (counts.get(feature.type) ?? 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

function wrapSelection(
  textarea: HTMLTextAreaElement,
  prefix: string,
  suffix: string,
  placeholder: string,
): void {
  const start = textarea.selectionStart ?? textarea.value.length;
  const end = textarea.selectionEnd ?? start;
  const selected = textarea.value.slice(start, end) || placeholder;
  const replacement = `${prefix}${selected}${suffix}`;
  textarea.setRangeText(replacement, start, end, "select");
  if (!textarea.value.slice(start, end)) {
    textarea.selectionStart = start + prefix.length;
    textarea.selectionEnd = start + prefix.length + selected.length;
  }
  textarea.dispatchEvent(new Event("input", { bubbles: true }));
  textarea.focus();
}

function prefixSelectionLines(textarea: HTMLTextAreaElement, prefix: string): void {
  const start = textarea.selectionStart ?? 0;
  const end = textarea.selectionEnd ?? start;
  const selected = textarea.value.slice(start, end) || "list item";
  const replacement = selected
    .split(/\n/)
    .map((line) => line.trim() ? `${prefix}${line}` : prefix.trimEnd())
    .join("\n");
  textarea.setRangeText(replacement, start, end, "select");
  textarea.dispatchEvent(new Event("input", { bubbles: true }));
  textarea.focus();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
