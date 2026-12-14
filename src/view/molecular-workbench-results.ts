import { setIcon, TFile, type App } from "obsidian";
import {
  normalizeStrategyCanvasWorkbenchWorkflow,
  strategyCanvasWorkbenchWorkflowLabel,
  type StrategyCanvasWorkbenchWorkflow,
} from "../notebook-canvas-strategy";
import {
  DEFAULT_GENETIC_CODE_ID,
  formatGeneticCodeContext,
  formatReadingFrameLabel,
} from "../plasmid/bio";
import { actionLabel, activityActorLabel, relativeTime, type ActivityEntry } from "./activity-log";
import { notify } from "../util/notify";
import { countLabel, dateTime } from "../util/i18n";
import { revealWorkbenchFile } from "./molecular-workbench-navigation";
import { readResultSourceObservations, readResultParentIdPaths } from "./result-source-check";
import { assessResultSourceRevision, normalizeResultSourceRevision, resultSourceObservationKey,
  type ResultSourceRevision, type ResultSourceObservation, type ResultSourceAssessment } from "../result-source-revision";

export type MolecularWorkbenchResultKind =
  | "import"
  | "digest"
  | "primer"
  | "export"
  | "cloning"
  | "annotation"
  | "translation"
  | "orf";

export type MolecularWorkbenchResultTone = "ok" | "warning" | "danger" | "neutral";

export type MolecularWorkbenchResultActionKind = "open" | "review" | "undo";

export interface MolecularWorkbenchResultDetail {
  label: string;
  value: string;
  mono?: boolean;
}

export interface MolecularWorkbenchResultAction {
  parentId?: string;
  sourceRevision?: ResultSourceRevision;
  kind: MolecularWorkbenchResultActionKind;
  label: string;
  path?: string;
  message?: string;
}

export type MolecularWorkbenchResultPathKind =
  | "output"
  | "source"
  | "review"
  | "report"
  | "provenance"
  | "artifact";

export interface MolecularWorkbenchResultPath {
  parentId?: string;
  sourceRevision?: ResultSourceRevision;
  missing?: boolean;
  kind: MolecularWorkbenchResultPathKind;
  label: string;
  path: string;
  shortPath: string;
  primary: boolean;
  reviewable: boolean;
}

export interface MolecularWorkbenchResultCard {
  sourceRevision?: ResultSourceRevision;
  sourceRevisions: ResultSourceRevision[];
  sourceAssessment: ResultSourceAssessment;
  id: string;
  kind: MolecularWorkbenchResultKind;
  tone: MolecularWorkbenchResultTone;
  icon: string;
  statusLabel: string;
  title: string;
  summary: string;
  details: MolecularWorkbenchResultDetail[];
  warnings: string[];
  warningSummary: string;
  warningDetail: string;
  outputPaths: MolecularWorkbenchResultPath[];
  undoGuidance: string;
  provenance: string[];
  time: string;
  relativeTime: string;
  source: string;
  actions: {
    primary: MolecularWorkbenchResultAction;
    secondary?: MolecularWorkbenchResultAction;
  };
}

export interface BuildMolecularWorkbenchResultCardsOptions {
  parentIdPaths?: ReadonlyMap<string, string>;
  /** Keys include identity, historical path and ID-less capture order; use resultSourceObservationKey(). */
  sourceObservations?: ReadonlyMap<string, ResultSourceObservation>;
  sourcePath?: string | null;
  entityName?: string;
  limit?: number;
  now?: number;
}

export interface RenderMolecularWorkbenchResultCardsOptions {
  app: App;
  sourceFile: TFile | null;
}

const DEFAULT_RESULT_CARD_LIMIT = 5;

const RESULT_KIND_LABELS: Record<MolecularWorkbenchResultKind, string> = {
  import: "Import",
  digest: "Digest",
  primer: "Primer",
  export: "Export",
  cloning: "Cloning",
  annotation: "Annotation",
  translation: "Translation",
  orf: "ORF",
};

const RESULT_KIND_ICONS: Record<MolecularWorkbenchResultKind, string> = {
  import: "upload",
  digest: "scissors-line-dashed",
  primer: "scan-line",
  export: "download",
  cloning: "workflow",
  annotation: "tags",
  translation: "languages",
  orf: "brackets",
};

export function buildMolecularWorkbenchResultCards(
  entries: readonly ActivityEntry[],
  options: BuildMolecularWorkbenchResultCardsOptions = {},
): MolecularWorkbenchResultCard[] {
  const now = options.now ?? Date.now();
  const cards: MolecularWorkbenchResultCard[] = [];
  const limit = Math.max(1, options.limit ?? DEFAULT_RESULT_CARD_LIMIT);
  for (const entry of entries) {
    const kind = classifyResultEntry(entry);
    if (!kind) continue;
    cards.push(buildResultCard(entry, kind, options, now));
    if (cards.length >= limit) break;
  }
  return cards;
}

export function renderMolecularWorkbenchResultCards(
  parent: HTMLElement,
  cards: readonly MolecularWorkbenchResultCard[],
  options: RenderMolecularWorkbenchResultCardsOptions,
): void {
  if (cards.length === 0) return;

  const section = parent.createDiv({
    cls: "molbio-molecular-workbench-results",
    attr: {
      "aria-description": "Recent molecular operation results",
      "data-full-text": "Recent molecular operation results",
    },
  });
  const header = section.createDiv({ cls: "molbio-molecular-workbench-results-header" });
  const title = header.createDiv({ cls: "molbio-molecular-workbench-results-title" });
  setIcon(title.createSpan({ cls: "molbio-molecular-workbench-results-title-icon" }), "sparkles");
  title.createEl("h3", { text: "Results" });
  header.createSpan({
    cls: "molbio-molecular-workbench-results-count",
    text: cards.length.toLocaleString(),
    attr: {
      "aria-description": `${cards.length.toLocaleString()} recent result cards`,
      "data-full-text": `${cards.length.toLocaleString()} recent result cards`,
    },
  });

  const list = section.createEl("ul", { cls: "molbio-molecular-workbench-result-list" });
  for (const card of cards) {
    renderResultCard(list, card, options);
  }
}

function renderResultCard(
  parent: HTMLElement,
  card: MolecularWorkbenchResultCard,
  options: RenderMolecularWorkbenchResultCardsOptions,
): void {
  const item = parent.createEl("li", {
    cls: `molbio-molecular-workbench-result-card molbio-molecular-workbench-result-card--${card.kind} molbio-molecular-workbench-result-card--${card.tone}`,
  });
  item.dataset.resultKind = card.kind;
  item.dataset.resultTone = card.tone;

  const icon = item.createSpan({ cls: "molbio-molecular-workbench-result-icon" });
  setIcon(icon, card.icon);

  const body = item.createDiv({ cls: "molbio-molecular-workbench-result-body" });
  const head = body.createDiv({ cls: "molbio-molecular-workbench-result-head" });
  const copy = head.createDiv({ cls: "molbio-molecular-workbench-result-copy" });
  const titleRow = copy.createDiv({ cls: "molbio-molecular-workbench-result-title-row" });
  titleRow.createSpan({
    cls: "molbio-molecular-workbench-result-kind",
    text: RESULT_KIND_LABELS[card.kind],
  });
  const state = titleRow.createSpan({
    cls: "molbio-molecular-workbench-result-state",
    text: card.statusLabel,
    attr: {
      "aria-description": resultStateTitle(card),
      "data-full-text": resultStateTitle(card),
    },
  });
  state.dataset.resultTone = card.tone;
  titleRow.createEl("h4", {
    cls: "molbio-molecular-workbench-result-title",
    text: card.title,
  });
  copy.createDiv({
    cls: "molbio-molecular-workbench-result-summary",
    text: card.summary,
  });

  head.createSpan({
    cls: "molbio-molecular-workbench-result-time",
    text: card.relativeTime,
    attr: {
      "aria-description": card.time,
      "data-full-text": card.time,
    },
  });

  if (card.warnings.length > 0) {
    const warnings = body.createDiv({
      cls: "molbio-molecular-workbench-result-warnings",
      attr: {
        "aria-description": card.warningDetail,
        "data-full-text": card.warningDetail,
      },
    });
    setIcon(warnings.createSpan({ cls: "molbio-molecular-workbench-result-warning-icon" }), "triangle-alert");
    warnings.createSpan({ text: card.warningSummary });
  }

  renderMolecularWorkbenchResultDetails(body, card, options);
}

/** Local date and time, with the age while it is under a day. */
export function activityWhen(iso: string, now: number = Date.now()): string {
  const at = Date.parse(iso);
  if (Number.isNaN(at)) return iso;
  return now - at < 86_400_000 ? `${dateTime(at)} (${relativeTime(iso, now)})` : dateTime(at);
}

/** An agent's recorded replace, delete or reverse complement as a sentence: "Replaced C at 100 with A". */
export function sequenceEditSentence(change: unknown): string | null {
  const c = change as Record<string, unknown> | null;
  if (!c?.deletedBases) return null;
  const at = c.absStart === c.absEnd ? c.absStart : `${c.absStart}..${c.absEnd}`;
  // Private notes record a length and digest in place of their bases.
  const bases = (value: unknown) => typeof value === "string" && value.length <= 12 ? value
    : `${Number((value as { length?: number } | null)?.length).toLocaleString()} bp`;
  return c.intent === "replace" ? `Replaced ${bases(c.deletedBases)} at ${at} with ${bases(c.insertedBases)}`
    : c.intent === "delete" ? `Deleted ${bases(c.deletedBases)} at ${at}`
    : c.intent === "reverse-complement-range" ? `Reverse-complemented ${at}` : null;
}

/** Label and value pairs, as a result card's Details and an Activity record's audit data show them. */
export function renderMolecularWorkbenchResultDetailList(parent: HTMLElement, details: readonly MolecularWorkbenchResultDetail[]): void {
  const list = parent.createEl("dl", { cls: "molbio-molecular-workbench-result-details" });
  for (const detail of details) {
    const row = list.createDiv({
      cls: `molbio-molecular-workbench-result-detail${detail.mono ? " molbio-molecular-workbench-result-detail--mono" : ""}`,
    });
    row.createEl("dt", { text: detail.label });
    row.createEl("dd", { text: detail.value });
  }
}

/** Shared evidence for standalone cards and the single Activity log entry. */
export function renderMolecularWorkbenchResultDetails(
  body: HTMLElement,
  card: MolecularWorkbenchResultCard,
  options: RenderMolecularWorkbenchResultCardsOptions,
): void {
  body.createDiv({
    cls: `molbio-molecular-workbench-result-source-state molbio-molecular-workbench-result-source-state--${card.sourceAssessment.state}`,
    text: card.sourceAssessment.label,
    attr: { "aria-description": card.sourceAssessment.description },
  });
  if (card.sourceAssessment.reason) {
    body.createDiv({
      cls: "molbio-molecular-workbench-result-source-reason",
      text: card.sourceAssessment.reason,
    });
  }

  if (card.details.length > 0 || card.warnings.length > 0 || card.outputPaths.length > 0) {
    // Native disclosure keeps click/Enter/Space behavior and focus on the same
    // summary. All values remain real text, including in the compact rail.
    const disclosure = body.createEl("details", { cls: "molbio-molecular-workbench-result-disclosure" });
    disclosure.createEl("summary", {
      text: card.outputPaths.length > 0 ? "Details and files" : "Details",
    });
    if (card.warnings.length > 0) {
      const warnings = disclosure.createEl("ul", { cls: "molbio-molecular-workbench-result-warning-list" });
      for (const warning of card.warnings) warnings.createEl("li", { text: warning });
    }
    if (card.details.length > 0) renderMolecularWorkbenchResultDetailList(disclosure, card.details);
    if (card.outputPaths.length > 0) {
      const files = disclosure.createEl("ul", { cls: "molbio-molecular-workbench-result-files" });
      for (const file of card.outputPaths) {
        const row = files.createEl("li");
        row.createSpan({ cls: "molbio-molecular-workbench-result-file-kind", text: file.label });
        if (file.missing || !(options.app.vault.getAbstractFileByPath(file.path) instanceof TFile)) {
          row.createSpan({ text: `${file.path} · not found` });
          continue;
        }
        // The primary footer action already opens this output.
        if (file.kind !== "source" && file.path === card.actions.primary.path) {
          row.createSpan({ text: file.path });
          continue;
        }
        const open = row.createEl("button", {
          cls: "molbio-molecular-workbench-result-file",
          text: file.path,
          attr: { type: "button", "aria-label": `Open ${file.label.toLowerCase()}: ${file.path}` },
        });
        open.dataset.artifactPath = file.path;
        if (file.parentId && !file.sourceRevision) {
          open.setAttribute("aria-description", "Parent matched by ID, not verified");
          row.createSpan({ cls: "molbio-molecular-workbench-result-file-kind", text: " · unverified" });
        }
        open.addEventListener("click", () => {
          void handleResultAction({ kind: "open", label: file.label, path: file.path,
            sourceRevision: file.sourceRevision, parentId: file.parentId }, options);
        });
      }
    }
  }

  const footer = body.createDiv({ cls: "molbio-molecular-workbench-result-footer" });
  footer.createSpan({
    cls: "molbio-molecular-workbench-result-provenance",
    text: card.provenance.join(" · "),
    attr: {
      "aria-description": card.provenance.join("\n"),
      "data-full-text": card.provenance.join("\n"),
    },
  });

  const actions = footer.createDiv({ cls: "molbio-molecular-workbench-result-actions" });
  if (!card.outputPaths.some((file) => file.kind === "source" && file.path === card.actions.primary.path)) {
    renderResultAction(actions, card.actions.primary, options, true);
  }
  if (card.actions.secondary && !card.outputPaths.some((file) => file.path === card.actions.secondary?.path)) {
    renderResultAction(actions, card.actions.secondary, options, false);
  }
}

function renderResultAction(
  parent: HTMLElement,
  action: MolecularWorkbenchResultAction,
  options: RenderMolecularWorkbenchResultCardsOptions,
  primary: boolean,
): void {
  // A button must do something. An action with no path would only repeat the card's summary.
  if (!action.path) return;
  const button = parent.createEl("button", {
    cls: `molbio-molecular-workbench-result-action${primary ? " molbio-molecular-workbench-result-action--primary" : ""}`,
    attr: {
      type: "button",
      "aria-label": actionTitle(action),
      "aria-description": actionTitle(action),
      "data-full-text": actionTitle(action),
      ...(action.path ? { "data-artifact-path": action.path } : {}),
    },
  });
  setIcon(button.createSpan(), actionIcon(action));
  button.createSpan({ text: compactActionLabel(action.label) });
  button.addEventListener("click", () => {
    void handleResultAction(action, options);
  });
}

async function handleResultAction(
  action: MolecularWorkbenchResultAction,
  options: RenderMolecularWorkbenchResultCardsOptions,
): Promise<void> {
  if ((action.kind === "open" || action.kind === "review") && action.path) {
    try {
      // Recheck identity at click time: a rendered card can outlive a rename,
      // deletion, or another record taking over its historical path.
      let path: string | undefined = action.path;
      if (action.sourceRevision) {
        const observations = await readResultSourceObservations(options.app, [action.sourceRevision]);
        path = observations.get(resultSourceObservationKey(action.sourceRevision))?.currentPath;
      } else if (action.parentId) {
        path = (await readResultParentIdPaths(options.app, [action.parentId])).get(action.parentId);
      }
      const target = path ? options.app.vault.getAbstractFileByPath(path) : null;
      if (target instanceof TFile) await revealWorkbenchFile(options.app, target);
      else notify.warn(`${action.path} not found.`);
    } catch (err) {
      notify.error(`Open ${action.path}`, err);
    }
    return;
  }
  if (action.kind === "undo") {
    notify.ok(action.message ?? "Use Obsidian undo or file history from the source note to reverse this operation.");
    return;
  }
  notify.ok(action.message ?? action.path ?? action.label);
}

function buildResultCard(
  entry: ActivityEntry,
  kind: MolecularWorkbenchResultKind,
  options: BuildMolecularWorkbenchResultCardsOptions,
  now: number,
): MolecularWorkbenchResultCard {
  const meta = entryMetadata(entry);
  const sourceRevisions = (Array.isArray(meta.sourceRevisions) ? meta.sourceRevisions : [])
    .map(normalizeResultSourceRevision).filter((source): source is ResultSourceRevision => !!source);
  const legacySourceRevision = normalizeResultSourceRevision(meta.sourceRevision);
  if (sourceRevisions.length === 0 && legacySourceRevision) sourceRevisions.push(legacySourceRevision);
  // Cloning events recorded IDs beside the revisions. Recover only an
  // unambiguous positional binding; deduplicated ID lists can be shorter.
  const parentIds = stringList(meta, ["parentNoteIds"]);
  const recordedParents = stringList(meta, ["parentPaths"]);
  const legacyParentIds = sourceRevisions.length === 0 && recordedParents.length === 0 ? parentIds : [];
  if (parentIds.length === sourceRevisions.length && (recordedParents.length === 0
    || recordedParents.length === sourceRevisions.length && recordedParents.every((path, index) => path === sourceRevisions[index].path))) {
    sourceRevisions.forEach((source, index) => {
      if (!source.id && parentIds[index] !== source.path) source.id = parentIds[index];
    });
  }
  const sourceRevision = sourceRevisions[0];
  const observation = (source: ResultSourceRevision) => options.sourceObservations?.get(resultSourceObservationKey(source));
  const currentPath = (source: ResultSourceRevision) => observation(source)?.currentPath ?? source.path;
  const sourceLinks = (source: ResultSourceRevision): string[] => {
    const observed = observation(source);
    // A missing or ambiguous parent must not open whoever reused its path.
    if (observed && (observed.state === "missing" || observed.state === "unknown" && !observed.currentPath)) return [];
    return [currentPath(source)];
  };
  const sourceContext = {
    canRecompute: kind !== "export" && kind !== "import",
    ...(kind === "export" ? { sourcePath: options.sourcePath
      ?? firstString(meta, ["sourcePath", "sourceNotePath", "targetPlasmidPath", "targetPath"]) ?? undefined } : {}),
  };
  const assessments = sourceRevisions.map((source) => assessResultSourceRevision(source, observation(source), sourceContext));
  // Never call a multi-parent result current when even one input changed or
  // could not be checked. A known change/missing input takes priority.
  let sourceAssessment = assessments.find((assessment) => assessment.state === "changed")
    ?? assessments.find((assessment) => assessment.state === "missing")
    ?? assessments.find((assessment) => assessment.state === "unknown")
    ?? assessments[0] ?? assessResultSourceRevision(undefined, undefined, sourceContext);
  const movedSources = sourceRevisions.filter((source) => currentPath(source) !== source.path);
  if (movedSources.length > 0) sourceAssessment = { ...sourceAssessment,
    description: [sourceAssessment.description, ...movedSources.map((source) => `Recorded at ${source.path}; now ${currentPath(source)}.`)].join(" ") };
  const parentPaths = uniqueStrings([
    ...legacyParentIds.flatMap((id) => options.parentIdPaths?.get(id) ?? []),
    ...stringList(meta, ["parentPaths"]).flatMap((path) => {
      const sources = sourceRevisions.filter((source) => source.path === path);
      return sources.length ? sources.flatMap(sourceLinks) : [path];
    }),
    ...(sourceRevisions.length > 1 || entry.action === "pcr-product" || entry.action === "assembly"
      ? sourceRevisions.flatMap(sourceLinks) : []),
  ]);
  const sourceNeedsReview = sourceAssessment.state === "changed" || sourceAssessment.state === "missing";
  const operation = operationNameForResult(entry, meta);
  const status = firstString(meta, ["resultStatus", "status", "outcome"]);
  const warnings = resultWarningList(entry, kind, meta);
  const executionTone = toneForStatus(status, warnings);
  const tone = sourceNeedsReview && executionTone !== "danger" ? "warning" : executionTone;
  const artifactPaths = stringList(meta, ["artifactPaths", "outputPaths", "artifacts"]);
  const outputPath = firstString(meta, [
    "canvasPath",
    "outputNotePath",
    "reviewPath",
    "reportPath",
    "artifactPath",
    "exportPath",
    "outputPath",
    "path",
    "written",
    "createdPath",
    "filePath",
  ])
    ?? artifactPaths[0]
    ?? parseOutputPath(entry.detail);
  const provenancePath = firstString(meta, ["provenancePath"]);
  const reportPath = firstString(meta, ["reportPath"]);
  const reviewPath = firstString(meta, ["reviewPath"]);
  const fallbackSourcePath = entry.action === "ligation" && options.sourcePath === outputPath ? null : options.sourcePath;
  const sourcePath = sourceRevision ? sourceLinks(sourceRevision)[0] : fallbackSourcePath ?? firstString(meta, ["sourcePath", "sourceNotePath", "targetPlasmidPath", "targetPath"]);
  const title = titleForResult(entry, kind, meta, operation);
  const details = detailsForResult(entry, kind, meta, outputPath).flatMap((item) => {
    if (item.label !== "Parents" || legacyParentIds.length === 0) return [item];
    const unresolved = legacyParentIds.filter((id) => !options.parentIdPaths?.has(id));
    return unresolved.length ? [{ ...item, value: unresolved.join(", ") }] : [];
  });
  const outputPaths = collectResultOutputPaths({
    primaryPath: outputPath ?? reportPath ?? provenancePath,
    outputPath,
    sourcePath,
    reviewPath,
    reportPath,
    provenancePath,
    artifactPaths,
    parentPaths,
  });
  // Activity uses this file list in place of its transcript artifact controls.
  // Preserve destinations recorded in outputPaths or structured artifacts too.
  for (const artifact of collectMolecularWorkbenchTranscriptArtifacts(entry)) {
    if (!outputPaths.some((file) => file.path === artifact.path)) {
      outputPaths.push({ ...artifact, primary: artifact.path === outputPath });
    }
  }
  // Retain unresolved parents as evidence, without offering a creating link.
  for (const source of sourceRevisions) {
    const isParent = recordedParents.includes(source.path) || sourceRevisions.length > 1
      || entry.action === "pcr-product" || entry.action === "assembly";
    if (isParent && sourceLinks(source).length === 0 && !outputPaths.some((file) => file.path === source.path)) {
      outputPaths.push({ kind: "source", label: "Parent", path: source.path,
        shortPath: shortenTranscriptArtifactPath(source.path), primary: false, reviewable: false, missing: true,
        sourceRevision: source });
    }
  }
  for (const file of outputPaths) {
    if (file.kind === "source") {
      file.sourceRevision ??= sourceRevisions.find((source) => sourceLinks(source).includes(file.path));
      file.parentId = legacyParentIds.find((id) => options.parentIdPaths?.get(id) === file.path);
    }
  }
  const primary = primaryActionForResult(
    kind,
    outputPath ?? reportPath ?? provenancePath,
    title,
    entry.detail,
    reviewPath ?? sourcePath ?? undefined,
  );
  const secondary = secondaryActionForResult(kind, {
    primaryPath: primary.path,
    sourcePath,
    provenancePath,
    reportPath,
    reviewPath,
    summary: entry.detail,
  });

  for (const action of [primary, secondary]) {
    if (action?.path) action.sourceRevision = outputPaths.find((file) => file.kind === "source" && file.path === action.path)?.sourceRevision;
  }
  return {
    sourceRevision,
    sourceRevisions,
    sourceAssessment,
    id: resultCardId(entry, kind),
    kind,
    tone,
    icon: RESULT_KIND_ICONS[kind],
    statusLabel: sourceNeedsReview && tone !== "danger" ? "review" : resultStatusLabel(tone, status, warnings),
    title,
    summary: entry.detail || actionLabel(entry.action),
    // File destinations have their own labelled list below the scientific fields.
    details: details.filter((detail) => !detail.mono || !outputPaths.some((file) => file.path === detail.value)),
    warnings,
    warningSummary: warningSummary(warnings),
    warningDetail: warningDetail(warnings),
    outputPaths,
    undoGuidance: undoGuidanceForResult(kind, outputPaths),
    provenance: provenanceParts(entry, operation, sourcePath),
    time: entry.time,
    relativeTime: relativeTime(entry.time, now),
    source: entry.by || "user",
    actions: {
      primary,
      ...(secondary ? { secondary } : {}),
    },
  };
}

function resultStatusLabel(
  tone: MolecularWorkbenchResultTone,
  status: string | undefined,
  warnings: readonly string[],
): string {
  const normalized = status?.trim().toLowerCase() ?? "";
  if (["failed", "failure", "error"].includes(normalized)) return "failed";
  if (["warning", "warn", "partial"].includes(normalized) || warnings.length > 0) return "review";
  if (["succeeded", "success", "ok", "saved", "complete", "completed", "passed"].includes(normalized)) return "ok";
  if (["note", "recorded"].includes(normalized)) return "note";
  if (tone === "danger") return "failed";
  if (tone === "warning") return "review";
  if (tone === "ok") return "ok";
  return "recorded";
}

function resultStateTitle(card: MolecularWorkbenchResultCard): string {
  return [
    `Status: ${card.statusLabel}`,
    card.warnings.length > 0 ? card.warningDetail : null,
    card.outputPaths.length > 0 ? resultPathDetail(card.outputPaths) : null,
  ].filter((part): part is string => !!part).join("\n");
}

function classifyResultEntry(entry: ActivityEntry): MolecularWorkbenchResultKind | null {
  const meta = entryMetadata(entry);
  const operation = firstString(meta, ["operationId"]) ?? entry.action;
  // Names, summaries and user-supplied method text are content, not operation
  // identity. They must never create or change a workflow result kind.
  const haystack = `${entry.action} ${operation}`.toLowerCase().replace(/_/g, "-").replace(/\bmolbio-/g, "");

  if (/\b(import-genbank|import-fasta|genbank import|fasta import|imported from|imported)\b/.test(haystack)) return "import";
  if (/\b(find[-_\s]?orfs?|open reading frame|orf scan|orf finder)\b/.test(haystack)) return "orf";
  if (/\b(translate[-_\s]?sequence|translat(?:e|ed|ion)|protein note|cds protein)\b/.test(haystack)) return "translation";
  if (/\b(auto-annotate|batch annotation|annotat(?:e|ed|ion))\b/.test(haystack)) return "annotation";
  if (isStrategyCanvasActivity(entry, meta)) return "cloning";
  if (/\b(digest|restriction scan|restriction digest)\b/.test(haystack)) return "digest";
  if (/\b(primer|pcr)\b/.test(haystack)) return "primer";
  if (/\b(genbank|export|ro-crate|rocrate|png|svg|csv|tsv|snapshot|fasta)\b/.test(haystack)) return "export";
  if (/\b(cloning|assembly|ligation|gibson|gateway|golden[- ]?gate|canvas|lineage|subclone|strategy)\b/.test(haystack)) return "cloning";
  return null;
}

function titleForResult(
  entry: ActivityEntry,
  kind: MolecularWorkbenchResultKind,
  meta: Record<string, unknown>,
  operation: string,
): string {
  const displayName = firstString(meta, ["displayName", "fullOutputName", "outputFileStem"]);
  if (displayName) return displayName;

  if (kind === "import") {
    const format = exportFormat(entry, meta);
    return format ? `${format} import` : "Import result";
  }

  if (kind === "digest") {
    const enzymes = enzymeList(entry, meta);
    return enzymes.length > 0 ? `${compactList(enzymes, 3)} digest` : "Digest result";
  }

  if (kind === "primer") {
    const primers = primerList(meta);
    if (primers.length > 0) return `${compactList(primers, 2)} primer result`;
    return operation === "pcr" || entry.action === "pcr-product" ? "PCR product" : "Primer design result";
  }

  if (kind === "export") {
    const format = exportFormat(entry, meta);
    return format ? `${format} export` : "Export result";
  }

  if (kind === "translation") {
    const frame = translationFrameDisplay(meta);
    return frame ? `Translation ${frame}` : "Translation result";
  }

  if (kind === "orf") {
    const frame = translationFrameDisplay(meta);
    return frame ? `ORF ${frame}` : "ORF result";
  }

  if (kind === "cloning") {
    const strategyWorkflow = strategyCanvasWorkflowForResult(entry, meta);
    if (strategyWorkflow) {
      return strategyCanvasResultTitle(strategyWorkflow);
    }
    return `${operationDisplay(operation)} result`;
  }

  const added = firstNumber(meta, ["addedCount", "featureCount", "annotationCount"]);
  return added != null ? `${added.toLocaleString()} annotation${added === 1 ? "" : "s"} applied` : "Annotation result";
}

function detailsForResult(
  entry: ActivityEntry,
  kind: MolecularWorkbenchResultKind,
  meta: Record<string, unknown>,
  outputPath: string | undefined,
): MolecularWorkbenchResultDetail[] {
  switch (kind) {
    case "import":
      return compactDetails([
        detail("Format", exportFormat(entry, meta)),
        detail("Output", outputPath, true),
        detail("Source", firstString(meta, ["sourcePath", "sourceNotePath", "sourceLabel", "importSource", "import_source"]), true),
        detail("Features", formatNumberOrParsed(firstNumber(meta, ["featureCount", "features"]), parseCount(entry.detail, "feature"))),
        detail("Sequence", formatBpValue(firstNumber(meta, ["sequenceLength", "lengthBp"]) ?? parseCount(entry.detail, "bp"))),
      ]);
    case "digest":
      return compactDetails([
        detail("Enzymes", completeList(enzymeList(entry, meta))),
        detail("Cuts", formatNumberOrParsed(firstNumber(meta, ["cutCount", "cuts"]), parseCount(entry.detail, "cut"))),
        detail("Fragments", formatNumberOrParsed(firstNumber(meta, ["fragmentCount", "fragments"]), parseCount(entry.detail, "fragment"))),
        detail("Ranges", completeList(rangeList(meta)), true),
        detail("Output", outputPath, true),
      ]);
    case "primer":
      return compactDetails([
        detail("Primers", completeList(primerList(meta))),
        detail("Tm", formatTemperature(firstNumber(meta, ["tm", "targetTm"]))),
        detail("Specificity", completeList(primerSpecificityList(meta))),
        detail("Target", firstString(meta, ["targetRange", "range", "newCoordinates", "region"]), true),
        detail("Product", formatBpValue(firstNumber(meta, ["productSize", "productLength", "lengthBp"]))),
        detail("Output", outputPath, true),
      ]);
    case "export":
      return compactDetails([
        detail("Format", exportFormat(entry, meta)),
        detail("Artifact", firstString(meta, ["artifactPath", "exportPath", "canvasPath"]) ?? stringList(meta, ["artifactPaths", "outputPaths", "artifacts"])[0] ?? parseOutputPath(entry.detail), true),
        detail("Output", outputPath, true),
        detail("Features", formatNumber(firstNumber(meta, ["featureCount", "features"]))),
        detail("Sequence", formatBpValue(firstNumber(meta, ["sequenceLength", "lengthBp"]))),
      ]);
    case "cloning":
      {
        const strategyWorkflow = strategyCanvasWorkflowForResult(entry, meta);
        if (strategyWorkflow) {
          return compactDetails([
            detail("Workflow", strategyCanvasWorkbenchWorkflowLabel(strategyWorkflow)),
            detail("Method", firstString(meta, ["assemblyMethod", "method"]) ?? strategyCanvasWorkbenchWorkflowLabel(strategyWorkflow)),
            detail("Canvas", outputPath, true),
            detail("Nodes", formatNumber(firstNumber(meta, ["nodeCount", "nodes"]))),
            detail("Warnings", formatNumber(firstNumber(meta, ["warningCount", "warningsCount"]))),
          ]);
        }
      }
      return compactDetails([
        detail("Method", operationDisplay(firstString(meta, ["operationId", "method"]) ?? entry.action)),
        detail("Product", firstString(meta, ["displayName", "fullOutputName", "productName"])),
        // Tracked parents are already linked in the file list below.
        ...(stringList(meta, ["parentPaths"]).length > 0 || Array.isArray(meta.sourceRevisions) ? []
          : [detail("Parents", completeList(stringList(meta, ["parentNoteIds", "parents"])), true)]),
        detail("Fragments", formatNumber(firstNumber(meta, ["fragmentCount", "fragments"]))),
        ...(entry.action === "ligation" ? [] : [detail("Output", outputPath, true)]),
      ]);
    case "translation":
      return compactDetails([
        detail("Code", translationCodeDisplay(meta)),
        detail("Frame", translationFrameDisplay(meta)),
        detail("Strand", translationStrandDisplay(meta)),
        detail("Range", translationRangeDisplay(meta), true),
        detail("Output", outputPath, true),
      ]);
    case "orf":
      return compactDetails([
        detail("Code", translationCodeDisplay(meta)),
        detail("Frame", translationFrameDisplay(meta)),
        detail("Strand", translationStrandDisplay(meta)),
        detail("Range", translationRangeDisplay(meta), true),
        detail("Length", formatAaValue(firstNumber(meta, ["lengthAa", "proteinLength", "aaLength"]))),
      ]);
    case "annotation":
      return compactDetails([
        detail("Added", formatNumberOrParsed(firstNumber(meta, ["addedCount", "featureCount", "annotationCount"]), parseCount(entry.detail, "feature"))),
        detail("Features", completeList(featureList(entry, meta))),
        detail("Ranges", completeList(rangeList(meta)), true),
        detail("Library", firstString(meta, ["library", "sourceLibrary", "actorClient"])),
        detail("Skipped", formatNumber(firstNumber(meta, ["skippedCount", "skipped"]))),
      ]);
  }
}

function primaryActionForResult(
  kind: MolecularWorkbenchResultKind,
  path: string | undefined,
  title: string,
  summary: string,
  reviewPath?: string,
): MolecularWorkbenchResultAction {
  if (path) {
    return {
      kind: "open",
      label: primaryOpenLabel(kind, path),
      path,
    };
  }
  if (reviewPath) {
    return {
      kind: "review",
      label: primaryReviewLabel(kind),
      path: reviewPath,
      message: `${title}\n${summary}`,
    };
  }
  return {
    kind: "review",
    label: primaryReviewLabel(kind),
    message: `${title}\n${summary}`,
  };
}

function secondaryActionForResult(
  kind: MolecularWorkbenchResultKind,
  input: {
    primaryPath?: string;
    sourcePath?: string | null;
    provenancePath?: string;
    reportPath?: string;
    reviewPath?: string;
    summary: string;
  },
): MolecularWorkbenchResultAction | undefined {
  if (kind === "annotation") {
    return {
      kind: "undo",
      label: "Undo hint",
      message: "Auto-annotate writes are reviewable in the source note; use Obsidian undo or file history if the applied set should be reverted.",
    };
  }
  const reviewPath = [input.reviewPath, input.reportPath, input.provenancePath, input.sourcePath]
    .find((path): path is string => !!path && path !== input.primaryPath);
  if (reviewPath) {
    return {
      kind: "open",
      label: reviewPath === input.sourcePath ? "Source" : "Review",
      path: reviewPath,
    };
  }
  return {
    kind: "review",
    label: "Review",
    message: input.summary,
  };
}

function collectResultOutputPaths(input: {
  primaryPath?: string;
  outputPath?: string;
  sourcePath?: string | null;
  reviewPath?: string;
  reportPath?: string;
  provenancePath?: string;
  artifactPaths: readonly string[];
  parentPaths?: readonly string[];
}): MolecularWorkbenchResultPath[] {
  const out: MolecularWorkbenchResultPath[] = [];
  const seen = new Set<string>();
  const add = (
    kind: MolecularWorkbenchResultPathKind,
    label: string,
    path: string | null | undefined,
  ): void => {
    if (!path || seen.has(path)) return;
    seen.add(path);
    out.push({
      kind,
      label,
      path,
      shortPath: shortenTranscriptArtifactPath(path),
      primary: path === input.primaryPath,
      reviewable: kind === "source" || kind === "review" || kind === "report" || kind === "provenance",
    });
  };

  add("review", "Review", input.reviewPath);
  add("report", "Report", input.reportPath);
  add("provenance", "Provenance", input.provenancePath);
  add("output", "Output", input.outputPath);
  for (const path of input.artifactPaths) add("artifact", "Artifact", path);
  for (const path of input.parentPaths ?? []) add("source", "Parent", path);
  add("source", "Source", input.sourcePath);
  return out;
}

function resultPathDetail(paths: readonly { label: string; path: string }[]): string {
  return paths.map((path) => `${path.label}: ${path.path}`).join("\n");
}

function warningSummary(warnings: readonly string[]): string {
  return compactList(warnings, 2) ?? "Warnings 0";
}

function warningDetail(warnings: readonly string[]): string {
  if (warnings.length === 0) return "No warnings logged.";
  return warnings.map((warning, index) => `${index + 1}. ${warning}`).join("\n");
}

function undoGuidanceForResult(
  kind: MolecularWorkbenchResultKind,
  paths: readonly MolecularWorkbenchResultPath[],
): string {
  const target = paths.find((path) => path.kind === "source")
    ?? paths.find((path) => path.reviewable)
    ?? paths[0];
  const location = target ? `Open ${target.label.toLowerCase()} ${target.path}` : "Open the source or output note";
  return `${location}, then use Obsidian undo or file history to reverse this ${RESULT_KIND_LABELS[kind].toLowerCase()} operation. This card is non-destructive and never deletes generated files.`;
}

function primaryOpenLabel(kind: MolecularWorkbenchResultKind, path?: string): string {
  if (kind === "import") return "Open plasmid";
  if (path && /\.canvas$/i.test(path)) return "Open canvas";
  if (kind === "cloning") return "Open product";
  if (kind === "export") return "Open output";
  if (kind === "primer") return "Open primers";
  if (kind === "translation") return "Open protein";
  if (kind === "orf") return "Open ORF";
  return "Open result";
}

function primaryReviewLabel(kind: MolecularWorkbenchResultKind): string {
  if (kind === "import") return "Review import";
  if (kind === "digest") return "Review digest";
  if (kind === "primer") return "Review primers";
  if (kind === "export") return "Review export";
  if (kind === "cloning") return "Review build";
  if (kind === "translation") return "Review translation";
  if (kind === "orf") return "Review ORF";
  return "Review features";
}

function compactActionLabel(label: string): string {
  const normalized = label.toLowerCase();
  if (normalized === "open source") return "Source";
  if (normalized.startsWith("open ")) return "Open";
  if (normalized.startsWith("review ")) return "Review";
  if (normalized.startsWith("copy ")) return "Copy";
  return label;
}

function provenanceParts(entry: ActivityEntry, operation: string, sourcePath?: string | null): string[] {
  const parts = [`by ${entry.by || "user"}`];
  if (entry.source) parts.push(`via ${entry.source}`);
  if (operation) parts.push(`op ${operation}`);
  if (sourcePath) parts.push(sourcePath);
  return parts;
}

function toneForStatus(status: string | undefined, warnings: readonly string[]): MolecularWorkbenchResultTone {
  const normalized = (status ?? "").toLowerCase();
  if (normalized.includes("fail") || normalized.includes("error")) return "danger";
  if (normalized.includes("warn") || warnings.length > 0) return "warning";
  if (normalized.includes("success") || normalized.includes("succeed") || normalized.includes("ok")) return "ok";
  return "neutral";
}

function actionTitle(action: MolecularWorkbenchResultAction): string {
  if (action.path) return `${action.label}: ${action.path}`;
  return action.label;
}

function actionIcon(action: MolecularWorkbenchResultAction): string {
  if (action.kind === "open") return "external-link";
  if (action.kind === "undo") return "undo-2";
  return "search";
}

function resultCardId(entry: ActivityEntry, kind: MolecularWorkbenchResultKind): string {
  return `${kind}:${entry.time}:${entry.action}:${entry.detail}`.slice(0, 180);
}

function enzymeList(entry: ActivityEntry, meta: Record<string, unknown>): string[] {
  const explicit = stringList(meta, ["enzymes", "enzymeNames"]);
  if (explicit.length > 0) return explicit;
  const parsed = entry.detail.match(/^(.+?)\s*(?:\u2192|->)\s*\d+\s+(?:fragment|cut)/i);
  if (!parsed) return [];
  return parsed[1].split(/\s*,\s*|\s*\+\s*/).map((part) => part.trim()).filter(Boolean);
}

function primerList(meta: Record<string, unknown>): string[] {
  return stringList(meta, ["primers", "primerNames", "primerPair", "primerPaths"]);
}

function featureList(entry: ActivityEntry, meta: Record<string, unknown>): string[] {
  const explicit = stringList(meta, ["features", "featureNames", "annotations", "addedFeatures"]);
  if (explicit.length > 0) return explicit;
  const parsed = entry.detail.match(/features?:\s*(.+)$/i);
  if (!parsed) return [];
  return parsed[1].split(/\s*,\s*/).map((part) => part.trim()).filter(Boolean);
}

function rangeList(meta: Record<string, unknown>): string[] {
  return stringList(meta, ["ranges", "fragmentRanges", "targetRanges", "coordinates"]);
}

function warningList(meta: Record<string, unknown>): string[] {
  return stringList(meta, ["warnings", "warningMessages", "problems"]);
}

function resultWarningList(
  entry: ActivityEntry,
  kind: MolecularWorkbenchResultKind,
  meta: Record<string, unknown>,
): string[] {
  const warnings = warningList(meta);
  if (kind !== "primer") return warnings;

  return uniqueStrings([
    ...warnings,
    ...stringList(meta, ["primerWarnings", "specificityWarnings", "offTargetWarnings"]),
    ...primerWarningSummaryList(entry, meta),
  ]);
}

function primerWarningSummaryList(entry: ActivityEntry, meta: Record<string, unknown>): string[] {
  const warnings: string[] = [];
  const warningSummary = firstString(meta, ["warningSummary", "warningsSummary", "primerWarningSummary"]);
  if (warningSummary) warnings.push(warningSummary);

  const warningCount = firstNumber(meta, ["warningCount", "warningsCount", "primerWarningCount"])
    ?? parseCount(entry.detail, "warning");
  if (warningCount != null && warningCount > 0) {
    warnings.push(`${warningCount.toLocaleString()} warning${warningCount === 1 ? "" : "s"}`);
  }

  const status = firstString(meta, ["specificityStatus", "specificityResult", "specificityReview"]);
  if (status && /warn|risk|poor|low|off-target|off target/i.test(status)) {
    warnings.push(operationDisplay(status));
  }

  return warnings;
}

function primerSpecificityList(meta: Record<string, unknown>): string[] {
  const explicit = stringList(meta, [
    "specificitySummary",
    "specificitySummaries",
    "specificity",
    "specificityStatus",
    "offTargetSummary",
    "offTargetSummaries",
  ]);
  const out = [...explicit];

  const score = firstNumber(meta, [
    "specificityScore",
    "specificityScorePct",
    "specificityPercent",
    "specificityPct",
  ]);
  if (score != null) out.push(`score ${formatPercentScore(score)}`);

  const offTargets = firstNumber(meta, [
    "offTargetCount",
    "offTargets",
    "dangerousOffTargetCount",
    "dangerousOffTargets",
  ]);
  if (offTargets != null) {
    out.push(`${offTargets.toLocaleString()} off-target${offTargets === 1 ? "" : "s"}`);
  }

  return uniqueStrings(out);
}

function translationCodeDisplay(meta: Record<string, unknown>): string | undefined {
  const label = firstString(meta, ["geneticCodeLabel", "geneticCodeName", "translationCodeLabel"]);
  const table = firstNumber(meta, ["geneticCodeTable", "ncbiTable", "translationTable", "translTable"]);
  if (label && table != null && !/\btable\b/i.test(label)) return `${label} (NCBI table ${table})`;
  if (label) return label;

  const code = firstString(meta, ["geneticCode", "translationCode", "codonTable"]);
  if (!code || /^(standard|standard genetic code|1)$/i.test(code)) {
    return formatGeneticCodeContext(DEFAULT_GENETIC_CODE_ID);
  }
  return table != null ? `${operationDisplay(code)} (NCBI table ${table})` : operationDisplay(code);
}

function translationFrameDisplay(meta: Record<string, unknown>): string | undefined {
  const explicit = firstString(meta, ["frameLabel", "translationFrameLabel", "readingFrameLabel"]);
  if (explicit) return explicit;

  const strand = translationStrandNumber(meta);
  const signedText = firstString(meta, ["translationFrame", "readingFrame"]);
  if (signedText && /^[+-]?[123]$/.test(signedText)) {
    return signedFrameLabel(Number.parseInt(signedText, 10), strand);
  }
  const oneBasedFrame = firstNumber(meta, ["translationFrame", "readingFrame"]);
  if (oneBasedFrame != null) return signedFrameLabel(oneBasedFrame, strand);

  const zeroBasedFrame = firstNumber(meta, ["orfFrame", "frame0"]);
  if (zeroBasedFrame != null && zeroBasedFrame >= 0 && zeroBasedFrame <= 2) {
    return formatReadingFrameLabel(strand ?? 1, zeroBasedFrame as 0 | 1 | 2);
  }

  const frameText = firstString(meta, ["frame"]);
  if (frameText && /^[+-]?[123]$/.test(frameText)) {
    return signedFrameLabel(Number.parseInt(frameText, 10), strand);
  }
  const frame = firstNumber(meta, ["frame"]);
  if (frame == null) return undefined;
  if (frame === 0) return formatReadingFrameLabel(strand ?? 1, 0);
  return signedFrameLabel(frame, strand);
}

function translationStrandDisplay(meta: Record<string, unknown>): string | undefined {
  const strand = translationStrandNumber(meta);
  if (strand === 1) return "+";
  if (strand === -1) return "-";
  const direction = firstString(meta, ["direction", "translationDirection"]);
  if (!direction) return undefined;
  return /reverse|minus|complement/i.test(direction) ? "-" : "+";
}

function translationRangeDisplay(meta: Record<string, unknown>): string | undefined {
  const explicit = firstString(meta, ["sourceRange", "targetRange", "range", "coordinates", "newCoordinates"]);
  if (explicit) return explicit;
  const start = firstNumber(meta, ["start", "startBp", "sourceStart", "orfStart"]);
  const end = firstNumber(meta, ["end", "endBp", "sourceEnd", "orfEnd"]);
  if (start == null || end == null) return undefined;
  return `${Math.round(start).toLocaleString()}..${Math.round(end).toLocaleString()}`;
}

function translationStrandNumber(meta: Record<string, unknown>): 1 | -1 | undefined {
  for (const key of ["strand", "sourceStrand", "translationStrand", "orfStrand"]) {
    const value = meta[key];
    if (value === 1 || value === "+") return 1;
    if (value === -1 || value === "-") return -1;
    if (typeof value === "string") {
      if (/^(forward|plus|\+1?)$/i.test(value.trim())) return 1;
      if (/^(reverse|minus|complement|-1?)$/i.test(value.trim())) return -1;
    }
  }
  return undefined;
}

function signedFrameLabel(frame: number, strand: 1 | -1 | undefined): string | undefined {
  if (!Number.isFinite(frame)) return undefined;
  const abs = Math.abs(Math.round(frame));
  if (abs < 1 || abs > 3) return undefined;
  const prefix = frame < 0 || strand === -1 ? "-" : "+";
  return `${prefix}${abs}`;
}

function exportFormat(entry: ActivityEntry, meta: Record<string, unknown>): string | undefined {
  const explicit = firstString(meta, ["format", "artifactKind", "exportKind"]);
  if (explicit) return operationDisplay(explicit);
  const haystack = `${entry.action} ${entry.detail}`.toLowerCase();
  if (haystack.includes("genbank") || /\.gbk?\b/.test(haystack)) return "GenBank";
  if (haystack.includes("ro-crate") || haystack.includes("rocrate")) return "RO-Crate";
  if (haystack.includes("png")) return "PNG";
  if (haystack.includes("svg")) return "SVG";
  if (haystack.includes("csv")) return "CSV";
  if (haystack.includes("tsv")) return "TSV";
  if (haystack.includes("fasta")) return "FASTA";
  return undefined;
}

function isStrategyCanvasActivity(entry: ActivityEntry, meta: Record<string, unknown>): boolean {
  const operation = firstString(meta, ["operationId"]) ?? entry.action;
  const identity = `${entry.action} ${operation}`.toLowerCase();
  return /\b(canvas[-_ ]?strategy|strategy[-_ ]?canvas|cloning[-_ ]?canvas|cloning[-_ ]?strategy|create-cloning-canvas)\b/.test(identity)
    || /^(?:molbio_)?(canvas_strategy_emit|canvas[-_./]?cloning[-_./]?strategy|cloning_canvas)$/i.test(operation);
}

function strategyCanvasWorkflowForResult(
  entry: ActivityEntry,
  meta: Record<string, unknown>,
): StrategyCanvasWorkbenchWorkflow | null {
  if (!isStrategyCanvasActivity(entry, meta)) return null;
  const explicit = firstString(meta, ["strategyWorkflow", "canvasWorkflow", "workflow", "workflowType", "assemblyMethod", "method"]);
  if (explicit) return normalizeStrategyCanvasWorkbenchWorkflow(explicit);

  const haystack = [
    entry.action,
    entry.detail,
    operationNameForResult(entry, meta),
    firstString(meta, ["displayName", "fullOutputName", "outputFileStem"]),
  ].filter((part): part is string => !!part).join(" ").toLowerCase();
  if (/\bgolden[-_ ]?gate\b|\bgoldengate\b/.test(haystack)) return "golden-gate";
  if (/\bgibson\b/.test(haystack)) return "gibson";
  if (/\bpcr\b/.test(haystack)) return "pcr";
  if (/\bdigest\b|\brestriction\b/.test(haystack)) return "digest";
  if (/\bligat(?:e|ion)\b|\bsubclone\b/.test(haystack)) return "ligation";
  if (/\boverview\b/.test(haystack)) return "overview";
  return "strategy";
}

function strategyCanvasResultTitle(workflow: StrategyCanvasWorkbenchWorkflow): string {
  if (workflow === "strategy") return "Strategy canvas";
  return `${strategyCanvasWorkbenchWorkflowLabel(workflow)} strategy canvas`;
}

function parseOutputPath(detail: string): string | undefined {
  const parsed = detail.match(/(?:\u2192|->)\s*([^\s].+)$/);
  return parsed?.[1]?.trim();
}

function parseCount(detail: string, noun: string): number | undefined {
  const parsed = detail.match(new RegExp(`(\\d[\\d,]*)\\s+${noun}`, "i"));
  if (!parsed) return undefined;
  const count = Number.parseInt(parsed[1].replace(/,/g, ""), 10);
  return Number.isFinite(count) ? count : undefined;
}

function formatNumberOrParsed(value: number | undefined, fallback: number | undefined): string | undefined {
  return formatNumber(value ?? fallback);
}

function formatNumber(value: number | undefined): string | undefined {
  return value == null ? undefined : value.toLocaleString();
}

function formatBpValue(value: number | undefined): string | undefined {
  return value == null ? undefined : `${value.toLocaleString()} bp`;
}

function formatAaValue(value: number | undefined): string | undefined {
  return value == null ? undefined : `${value.toLocaleString()} aa`;
}

function formatTemperature(value: number | undefined): string | undefined {
  return value == null ? undefined : `${value.toFixed(1)} C`;
}

function formatPercentScore(value: number): string {
  const pct = value <= 1 ? value * 100 : value;
  return `${Math.max(0, Math.min(100, pct)).toFixed(pct % 1 === 0 ? 0 : 1)}%`;
}

function operationDisplay(value: string): string {
  const cleaned = value.trim();
  if (!cleaned) return "Operation";
  return cleaned
    .replace(/[_-]+/g, " ")
    .replace(/\b\w/g, (char) => char.toUpperCase());
}

function detail(label: string, value: string | undefined, mono = false): MolecularWorkbenchResultDetail | null {
  if (!value) return null;
  return { label, value, ...(mono ? { mono: true } : {}) };
}

function compactDetails(
  details: readonly (MolecularWorkbenchResultDetail | null)[],
): MolecularWorkbenchResultDetail[] {
  return details.filter((item): item is MolecularWorkbenchResultDetail => item != null);
}

function completeList(values: readonly string[]): string | undefined {
  return values.map((value) => value.trim()).filter(Boolean).join(", ") || undefined;
}

function compactList(values: readonly string[], limit: number): string | undefined {
  const clean = values.map((value) => value.trim()).filter(Boolean);
  if (clean.length === 0) return undefined;
  if (clean.length <= limit) return clean.join(", ");
  return `${clean.slice(0, limit).join(", ")} +${clean.length - limit}`;
}

function entryMetadata(entry: ActivityEntry): Record<string, unknown> {
  if (!entry.metadata || typeof entry.metadata !== "object") return {};
  const meta = entry.metadata as Record<string, unknown>;
  const provenance = meta.provenance;
  if (provenance && typeof provenance === "object" && !Array.isArray(provenance)) {
    return { ...(provenance as Record<string, unknown>), ...meta };
  }
  return meta;
}

function operationNameForResult(entry: ActivityEntry, meta: Record<string, unknown>): string {
  return firstString(meta, ["operationId", "operationName", "operation", "tool", "mcpToolName"])
    ?? entry.action;
}

function firstString(meta: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = meta[key];
    if (typeof value === "string" && value.trim().length > 0) return value.trim();
  }
  return undefined;
}

function firstNumber(meta: Record<string, unknown>, keys: readonly string[]): number | undefined {
  for (const key of keys) {
    const value = meta[key];
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (typeof value === "string" && /^[+-]?\d+(?:\.\d+)?$/.test(value.trim())) {
      const parsed = Number.parseFloat(value);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return undefined;
}

function stringList(meta: Record<string, unknown>, keys: readonly string[]): string[] {
  for (const key of keys) {
    const value = meta[key];
    const parsed = normalizeStringList(value);
    if (parsed.length > 0) return parsed;
  }
  return [];
}

function normalizeStringList(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.flatMap((item) => normalizeStringList(item));
  }
  if (typeof value === "string") {
    return value.split(/\s*,\s*|\s*;\s*/).map((part) => part.trim()).filter(Boolean);
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    for (const key of ["name", "label", "path", "range"]) {
      const found = record[key];
      if (typeof found === "string" && found.trim().length > 0) return [found.trim()];
    }
  }
  return [];
}

function uniqueStrings(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    const clean = value.trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

export type WorkbenchTranscriptOriginId =
  | "user"
  | "http-bridge"
  | "mcp"
  | "local-workbench"
  | "agent";

export type WorkbenchTranscriptTone = "neutral" | "ok" | "warning" | "danger" | "muted";

export interface WorkbenchTranscriptOrigin {
  id: WorkbenchTranscriptOriginId;
  label: string;
  detail: string;
}

export interface WorkbenchTranscriptOutcome {
  label: string;
  tone: WorkbenchTranscriptTone;
  resultStatus: string | null;
  validationStatus: string | null;
  detail: string | null;
}

export type WorkbenchTranscriptArtifactKind =
  | "output"
  | "report"
  | "provenance"
  | "review"
  | "artifact";

export interface WorkbenchTranscriptArtifact {
  kind: WorkbenchTranscriptArtifactKind;
  path: string;
  label: string;
  shortPath: string;
  reviewable: boolean;
  role: string | null;
}

export interface WorkbenchOperationTranscriptRow {
  actionLabel: string;
  detail: string;
  origin: WorkbenchTranscriptOrigin;
  outcome: WorkbenchTranscriptOutcome;
  detailParts: string[];
  artifacts: WorkbenchTranscriptArtifact[];
  visibleArtifacts: WorkbenchTranscriptArtifact[];
  artifactOverflow: number;
  reviewArtifact: WorkbenchTranscriptArtifact | null;
  copyText: string;
  detailText: string;
}

const VISIBLE_ARTIFACT_LIMIT = 3;

interface TranscriptMetadata {
  operationId?: string;
  operationName?: string;
  operation?: string;
  tool?: string;
  mcpToolName?: string;
  targetFeatureId?: string;
  outputNotePath?: string;
  reportPath?: string;
  provenancePath?: string;
  reviewPath?: string;
  artifactPaths?: string[];
  outputPaths?: string[];
  artifactPath?: string;
  canvasPath?: string;
  exportPath?: string;
  outputPath?: string;
  path?: string;
  written?: string;
  createdPath?: string;
  filePath?: string;
  artifacts?: unknown;
  previousCoordinates?: string;
  newCoordinates?: string;
  actorClient?: string;
  resultStatus?: string;
  status?: string;
  outcome?: string;
  validationStatus?: string;
  validationResult?: string;
  validation?: string;
  resultDetail?: string;
  geneticCode?: string;
  geneticCodeLabel?: string;
  geneticCodeName?: string;
  geneticCodeTable?: number;
  ncbiTable?: number;
  translationFrame?: string | number;
  translationFrameLabel?: string;
  readingFrame?: string | number;
  readingFrameLabel?: string;
  frame?: string | number;
  frameLabel?: string;
  strand?: string | number;
  sourceStrand?: string | number;
  translationStrand?: string | number;
  sourceRange?: string;
}

export function buildMolecularWorkbenchTranscriptRow(
  entry: ActivityEntry,
): WorkbenchOperationTranscriptRow {
  const origin = classifyMolecularWorkbenchTranscriptOrigin(entry);
  const outcome = buildMolecularWorkbenchTranscriptOutcome(entry);
  const artifacts = collectMolecularWorkbenchTranscriptArtifacts(entry);
  const visibleArtifacts = artifacts.slice(0, VISIBLE_ARTIFACT_LIMIT);
  const reviewArtifact = findReviewArtifact(artifacts);
  const detailParts = buildTranscriptDetailParts(entry, origin, outcome);
  const detail = cleanTranscriptValue(entry.detail);
  const action = formatTranscriptActionSlug(entry.action);
  const copyText = buildTranscriptCopyText(entry, origin, outcome, artifacts);
  const detailText = [
    `${action}${detail ? `: ${detail}` : ""}`,
    `time: ${entry.time}`,
    `origin: ${origin.label}`,
    outcome.resultStatus ? `result: ${outcome.resultStatus}` : null,
    outcome.validationStatus ? `validation: ${outcome.validationStatus}` : null,
    outcome.detail ? `detail: ${outcome.detail}` : null,
    ...detailParts,
    ...artifacts.map((artifact) => `${artifact.kind}: ${artifact.path}`),
  ].filter((part): part is string => !!part);

  return {
    actionLabel: action,
    detail,
    origin,
    outcome,
    detailParts,
    artifacts,
    visibleArtifacts,
    artifactOverflow: Math.max(0, artifacts.length - VISIBLE_ARTIFACT_LIMIT),
    reviewArtifact,
    copyText,
    detailText: detailText.join("\n"),
  };
}

export function classifyMolecularWorkbenchTranscriptOrigin(
  entry: ActivityEntry,
): WorkbenchTranscriptOrigin {
  const metadata = entryMetadata(entry) as TranscriptMetadata;
  const by = cleanTranscriptValue(entry.by).toLowerCase();
  const source = cleanTranscriptValue(entry.source).toLowerCase();
  const client = cleanTranscriptValue(metadata?.actorClient).toLowerCase();
  const operation = firstTranscriptMetadataString(metadata, ["operationId", "operationName", "operation", "tool", "mcpToolName"]).toLowerCase();
  const tokens = [by, source, client, operation].filter((token) => token.length > 0);

  if (tokens.some(isMcpTranscriptToken)) {
    return {
      id: "mcp",
      label: by.startsWith("http-bridge:") ? activityActorLabel(entry.by).replace(/via HTTP$/, "via MCP") : "Agent via MCP",
      detail: transcriptOriginDetail("MCP bridge", metadata?.actorClient, entry.source),
    };
  }

  if (tokens.some(isHttpBridgeTranscriptToken)) {
    return {
      id: "http-bridge",
      label: by.startsWith("http-bridge:") ? activityActorLabel(entry.by) : "Agent via HTTP",
      detail: transcriptOriginDetail("HTTP bridge", metadata?.actorClient, entry.source),
    };
  }

  if (
    by === "local-workbench"
    || by === "workbench"
    || by === "molecular-workbench"
    || client === "molecular-workbench"
    || source.startsWith("workbench")
    || source.startsWith("ui.")
  ) {
    return {
      id: "local-workbench",
      label: "Workbench",
      detail: transcriptOriginDetail("Local workbench", metadata?.actorClient, entry.source),
    };
  }

  if (!by || by === "user") {
    return {
      id: "user",
      label: "User",
      detail: "User action",
    };
  }

  return {
    id: "agent",
    label: activityActorLabel(cleanTranscriptValue(entry.by)) || "Agent",
    detail: transcriptOriginDetail(cleanTranscriptValue(entry.by) || "Agent", metadata?.actorClient, entry.source),
  };
}

export function buildMolecularWorkbenchTranscriptOutcome(
  entry: ActivityEntry,
): WorkbenchTranscriptOutcome {
  const metadata = entryMetadata(entry) as TranscriptMetadata;
  const resultStatus = firstTranscriptMetadataString(metadata, ["resultStatus", "status"])
    || firstTranscriptMetadataString(metadata, ["outcome"])
    || null;
  const validationStatus = firstTranscriptMetadataString(metadata, ["validationStatus", "validationResult", "validation"]) || null;
  const primaryStatus = resultStatus ?? validationStatus ?? (entry.action === "comment" ? "note" : "recorded");
  const savedDetail = cleanTranscriptValue(metadata?.resultDetail);
  // Older ligation events kept full-note hashes in their prose. Retain the
  // saved evidence, but show the same short source labels as new events.
  const detail = entry.action === "ligation" ? savedDetail.replace(
    /^Reviewed sources: backbone (.+?) @ sha256:[a-f0-9]{64}; insert (.+?) @ sha256:[a-f0-9]{64}\.$/i,
    "Backbone: $1. Insert: $2.",
  ) : savedDetail;
  return {
    label: transcriptStatusLabel(primaryStatus),
    tone: transcriptStatusTone(primaryStatus, validationStatus),
    resultStatus,
    validationStatus,
    detail: detail || null,
  };
}

export function collectMolecularWorkbenchTranscriptArtifacts(
  entry: ActivityEntry,
): WorkbenchTranscriptArtifact[] {
  const metadata = entryMetadata(entry) as TranscriptMetadata;
  const out: WorkbenchTranscriptArtifact[] = [];
  const seen = new Set<string>();
  const add = (
    kind: WorkbenchTranscriptArtifactKind,
    path: string | undefined,
    role: string | null = null,
  ): void => {
    const cleaned = cleanTranscriptValue(path);
    if (!cleaned || seen.has(cleaned)) return;
    seen.add(cleaned);
    out.push({
      kind,
      path: cleaned,
      label: transcriptArtifactLabel(kind),
      shortPath: shortenTranscriptArtifactPath(cleaned),
      reviewable: kind === "review" || kind === "report" || kind === "provenance",
      role,
    });
  };

  add("output", metadata?.outputNotePath);
  add("output", metadata?.canvasPath, "canvas");
  add("output", metadata?.outputPath);
  add("output", metadata?.path);
  add("output", metadata?.written);
  add("output", metadata?.createdPath);
  add("output", metadata?.filePath);
  add("artifact", metadata?.artifactPath);
  add("artifact", metadata?.exportPath, "export");
  add("report", metadata?.reportPath);
  add("provenance", metadata?.provenancePath);
  add("review", metadata?.reviewPath);
  for (const path of metadata?.artifactPaths ?? []) add("artifact", path);
  for (const path of metadata?.outputPaths ?? []) add("output", path);
  for (const artifact of normalizeTranscriptArtifactEntries(metadata?.artifacts)) {
    add(artifact.kind, artifact.path, artifact.role);
  }
  return out;
}

function buildTranscriptDetailParts(
  entry: ActivityEntry,
  origin: WorkbenchTranscriptOrigin,
  outcome: WorkbenchTranscriptOutcome,
): string[] {
  const metadata = entryMetadata(entry) as TranscriptMetadata;
  const metaRecord = entryMetadata(entry);
  const parts: string[] = [];
  if (entry.source && !origin.detail.includes(entry.source)) parts.push(`via ${entry.source}`);
  if (metadata?.actorClient && !origin.detail.includes(metadata.actorClient)) {
    parts.push(`client ${metadata.actorClient}`);
  }
  // The row's title already names an operation logged under its own id.
  if (metadata?.operationId && metadata.operationId !== entry.action
    && !entry.detail.toLowerCase().includes(metadata.operationId.toLowerCase())) {
    parts.push(`operation ${metadata.operationId}`);
  }
  if (metadata?.targetFeatureId) parts.push(`feature ${metadata.targetFeatureId}`);
  if (shouldExposeTranslationContext(entry, metaRecord)) {
    parts.push(...translationContextDetailParts(metaRecord));
  }
  if (metadata?.previousCoordinates || metadata?.newCoordinates) {
    parts.push(`coords ${metadata.previousCoordinates ?? "?"} -> ${metadata.newCoordinates ?? "?"}`);
  }
  if (outcome.detail) parts.push(outcome.detail);
  return parts;
}

function findReviewArtifact(
  artifacts: WorkbenchTranscriptArtifact[],
): WorkbenchTranscriptArtifact | null {
  return artifacts.find((artifact) => artifact.kind === "review")
    ?? artifacts.find((artifact) => artifact.kind === "report")
    ?? artifacts.find((artifact) => artifact.kind === "provenance")
    ?? null;
}

function buildTranscriptCopyText(
  entry: ActivityEntry,
  origin: WorkbenchTranscriptOrigin,
  outcome: WorkbenchTranscriptOutcome,
  artifacts: WorkbenchTranscriptArtifact[],
): string {
  const contextLines = shouldExposeTranslationContext(entry, entryMetadata(entry))
    ? translationContextCopyLines(entryMetadata(entry))
    : [];
  const lines = [
    `${formatTranscriptActionSlug(entry.action)}${entry.detail ? `: ${entry.detail}` : ""}`,
    `time: ${entry.time}`,
    `origin: ${origin.label}`,
    outcome.resultStatus ? `result: ${outcome.resultStatus}` : null,
    outcome.validationStatus ? `validation: ${outcome.validationStatus}` : null,
    outcome.detail ? `detail: ${outcome.detail}` : null,
    ...contextLines,
    artifacts.length > 0 ? "artifacts:" : null,
    ...artifacts.map((artifact) => `- ${artifact.label}: ${artifact.path}`),
  ].filter((line): line is string => !!line);
  return lines.join("\n");
}

function firstTranscriptMetadataString(
  metadata: TranscriptMetadata | undefined,
  keys: readonly (keyof TranscriptMetadata)[],
): string {
  if (!metadata) return "";
  for (const key of keys) {
    const value = metadata[key];
    if (typeof value === "string" && value.trim().length > 0) return value.trim();
  }
  return "";
}

function normalizeTranscriptArtifactEntries(value: unknown): {
  kind: WorkbenchTranscriptArtifactKind;
  path: string;
  role: string | null;
}[] {
  if (!value) return [];
  if (Array.isArray(value)) return value.flatMap((item) => normalizeTranscriptArtifactEntries(item));
  if (typeof value === "string") {
    return value.split(/\s*,\s*|\s*;\s*/).map((path) => ({
      kind: "artifact" as const,
      path: path.trim(),
      role: null,
    })).filter((artifact) => artifact.path.length > 0);
  }
  if (typeof value !== "object") return [];

  const record = value as Record<string, unknown>;
  const path = firstArtifactRecordString(record, ["path", "file", "filename", "href", "url", "name"]);
  if (!path) return [];
  const kind = normalizeTranscriptArtifactKind(firstArtifactRecordString(record, ["kind", "type", "role"]));
  const role = firstArtifactRecordString(record, ["role", "source", "description"]) || null;
  return [{ kind, path, role }];
}

function firstArtifactRecordString(
  record: Record<string, unknown>,
  keys: readonly string[],
): string {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim().length > 0) return value.trim();
  }
  return "";
}

function normalizeTranscriptArtifactKind(value: string): WorkbenchTranscriptArtifactKind {
  const normalized = value.toLowerCase();
  if (normalized.includes("report")) return "report";
  if (normalized.includes("provenance") || normalized.includes("audit")) return "provenance";
  if (normalized.includes("review") || normalized.includes("validation")) return "review";
  if (normalized.includes("output") || normalized.includes("canvas")) return "output";
  return "artifact";
}

function shouldExposeTranslationContext(entry: ActivityEntry, meta: Record<string, unknown>): boolean {
  const kind = classifyResultEntry(entry);
  if (kind === "translation" || kind === "orf") return true;
  return [
    "geneticCode",
    "geneticCodeLabel",
    "geneticCodeName",
    "geneticCodeTable",
    "translationFrame",
    "translationFrameLabel",
    "readingFrame",
    "readingFrameLabel",
    "frameLabel",
    "sourceStrand",
    "translationStrand",
    "sourceRange",
  ].some((key) => meta[key] != null);
}

function translationContextDetailParts(meta: Record<string, unknown>): string[] {
  return [
    labelValuePart("code", translationCodeDisplay(meta)),
    labelValuePart("frame", translationFrameDisplay(meta)),
    labelValuePart("strand", translationStrandDisplay(meta)),
    labelValuePart("range", translationRangeDisplay(meta)),
  ].filter((part): part is string => !!part);
}

function translationContextCopyLines(meta: Record<string, unknown>): string[] {
  return [
    labelValuePart("genetic_code", translationCodeDisplay(meta)),
    labelValuePart("frame", translationFrameDisplay(meta)),
    labelValuePart("strand", translationStrandDisplay(meta)),
    labelValuePart("range", translationRangeDisplay(meta)),
  ].filter((part): part is string => !!part);
}

function labelValuePart(label: string, value: string | undefined): string | null {
  return value ? `${label}: ${value}` : null;
}

function transcriptOriginDetail(label: string, actorClient: string | undefined, source: string | undefined): string {
  const parts = [label];
  if (actorClient && actorClient !== label) parts.push(actorClient);
  if (source) parts.push(source);
  return parts.join(" / ");
}

function isMcpTranscriptToken(token: string): boolean {
  return token === "mcp"
    || token === "mcp-bridge"
    || token.startsWith("mcp.")
    || token.startsWith("molbio_")
    || token.includes("mcp-server")
    || token.includes("model context protocol");
}

function isHttpBridgeTranscriptToken(token: string): boolean {
  return token === "http"
    || token === "http-bridge"
    || token === "bridge"
    || token.startsWith("http-bridge:")
    || token.startsWith("http-bridge.")
    || token.includes("localhost:7474");
}

function transcriptStatusTone(status: string, validationStatus: string | null): WorkbenchTranscriptTone {
  const normalized = status.toLowerCase();
  const validation = (validationStatus ?? "").toLowerCase();
  if (
    normalized.includes("fail")
    || normalized.includes("error")
    || normalized.includes("reject")
    || validation.includes("fail")
    || validation.includes("invalid")
  ) {
    return "danger";
  }
  if (
    normalized.includes("warn")
    || normalized.includes("partial")
    || normalized.includes("needs")
    || validation.includes("warn")
  ) {
    return "warning";
  }
  if (
    normalized.includes("success")
    || normalized.includes("succeed")
    || normalized === "ok"
    || normalized.includes("pass")
    || validation.includes("pass")
    || validation === "valid"
  ) {
    return "ok";
  }
  if (normalized === "note" || normalized === "recorded") return "muted";
  return "neutral";
}

function transcriptStatusLabel(status: string): string {
  const normalized = status.toLowerCase();
  if (normalized.includes("success") || normalized.includes("succeed")) return "Succeeded";
  if (normalized === "ok") return "OK";
  if (normalized.includes("pass") || normalized === "valid") return "Validated";
  if (normalized.includes("warn")) return "Warning";
  if (normalized.includes("partial")) return "Partial";
  if (normalized.includes("fail") || normalized.includes("error")) return "Failed";
  if (normalized === "note") return "Note";
  if (normalized === "recorded") return "Recorded";
  return formatTranscriptActionSlug(status);
}

function transcriptArtifactLabel(kind: WorkbenchTranscriptArtifactKind): string {
  if (kind === "output") return "Output";
  if (kind === "report") return "Report";
  if (kind === "provenance") return "Provenance";
  if (kind === "review") return "Review";
  return "Artifact";
}

function shortenTranscriptArtifactPath(path: string): string {
  if (path.length <= 42) return path;
  const parts = path.split("/").filter(Boolean);
  if (parts.length >= 2) {
    const last = parts[parts.length - 1];
    const parent = parts[parts.length - 2];
    return `${parent}/…/${last}`;
  }
  return `${path.slice(0, 18)}…${path.slice(-18)}`;
}

function formatTranscriptActionSlug(action: string): string {
  return cleanTranscriptValue(action)
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ") || "Activity";
}

function cleanTranscriptValue(value: string | null | undefined): string {
  return typeof value === "string" ? value.trim() : "";
}

export type WorkbenchWorkflowReviewKind =
  | "digest"
  | "primer-design"
  | "genbank-import"
  | "genbank-export"
  | "fasta-import"
  | "fasta-export"
  | "cloning-strategy"
  | "translation"
  | "orf";

export interface WorkbenchWorkflowReviewPrimaryAction {
  label: string;
  commandId: string;
  outputPath: string;
  mode: "open-output" | "run-review";
}

export type WorkbenchWorkflowReviewOutputKind = "source" | "canvas" | "note" | "report" | "artifact";

export interface WorkbenchWorkflowReviewOutputPath {
  label: string;
  path: string;
  shortPath: string;
  kind: WorkbenchWorkflowReviewOutputKind;
  primary: boolean;
  reviewable: boolean;
}

export interface WorkbenchWorkflowReviewSecondaryAction {
  label: string;
  title: string;
  mode: "open-path" | "run-command" | "show-guidance";
  path?: string;
  commandId?: string;
  message?: string;
}

export interface WorkbenchWorkflowReviewCard {
  id: string;
  kind: WorkbenchWorkflowReviewKind;
  title: string;
  sourceEntity: string;
  sourcePath: string;
  summary: string;
  ranges: string[];
  counts: string[];
  specificity: string[];
  warnings: string[];
  enzymeSet: string[];
  cutCount: number | null;
  fragmentCount: number | null;
  outputPath: string;
  outputKind: WorkbenchWorkflowReviewOutputKind;
  outputPaths: WorkbenchWorkflowReviewOutputPath[];
  warningSummary: string;
  warningDetail: string;
  undoGuidance: string;
  workflow: string;
  reportPath?: string;
  status: string;
  time: string;
  commandId: string;
  primaryLabel: string;
  primaryAction: WorkbenchWorkflowReviewPrimaryAction;
  secondaryActions: WorkbenchWorkflowReviewSecondaryAction[];
}

export interface BuildWorkbenchWorkflowReviewCardsOptions {
  entries: readonly ActivityEntry[];
  sourceEntity: string;
  sourcePath: string;
  limit?: number;
}

export interface RenderWorkbenchWorkflowReviewOptions extends BuildWorkbenchWorkflowReviewCardsOptions {
  onOpenPath: (path: string) => void;
  onRunCommand: (commandId: string) => void;
}

const DEFAULT_WORKFLOW_REVIEW_CARD_LIMIT = 5;

export function buildWorkbenchWorkflowReviewCards(
  opts: BuildWorkbenchWorkflowReviewCardsOptions,
): WorkbenchWorkflowReviewCard[] {
  const out: WorkbenchWorkflowReviewCard[] = [];
  const limit = Math.max(1, opts.limit ?? DEFAULT_WORKFLOW_REVIEW_CARD_LIMIT);
  for (const [index, entry] of opts.entries.entries()) {
    const kind = inferWorkflowKind(entry);
    if (!kind) continue;
    out.push(workflowCardFromEntry(entry, kind, opts, index));
    if (out.length >= limit) break;
  }
  return out;
}

export function renderMolecularWorkbenchWorkflowResults(
  parent: HTMLElement,
  opts: RenderWorkbenchWorkflowReviewOptions,
): WorkbenchWorkflowReviewCard[] {
  const cards = buildWorkbenchWorkflowReviewCards(opts);
  const section = parent.createDiv({ cls: "molbio-molecular-workbench-activity molbio-molecular-workbench-workflow-review" });
  section.dataset.molbioWorkbenchResults = "workflow-review";

  const header = section.createDiv({ cls: "molbio-molecular-workbench-activity-header" });
  const title = header.createDiv({ cls: "molbio-molecular-workbench-activity-title" });
  setIcon(title.createSpan({ cls: "molbio-molecular-workbench-activity-title-icon" }), "clipboard-check");
  title.createEl("h3", { text: "Review" });
  header.createSpan({
    cls: "molbio-molecular-workbench-activity-count",
    text: String(cards.length),
  });

  if (cards.length === 0) {
    section.createDiv({
      cls: "molbio-molecular-workbench-activity-empty",
      text: "No workflow outputs.",
    });
    return cards;
  }

  const list = section.createEl("ul", { cls: "molbio-molecular-workbench-activity-list" });
  for (const card of cards) {
    renderWorkflowReviewCard(list, card, opts);
  }
  return cards;
}

function renderWorkflowReviewCard(
  parent: HTMLElement,
  card: WorkbenchWorkflowReviewCard,
  opts: Pick<RenderWorkbenchWorkflowReviewOptions, "onOpenPath" | "onRunCommand">,
): void {
  const row = parent.createEl("li", {
    cls: "molbio-molecular-workbench-activity-row molbio-molecular-workbench-workflow-review-card",
  });
  row.dataset.workflowKind = card.kind;
  row.dataset.outputPath = card.outputPath;
  row.dataset.outputKind = card.outputKind;
  row.dataset.warningCount = String(card.warnings.length);
  row.dataset.fullText = workflowReviewCardDetail(card);
  row.setAttribute("aria-description", workflowReviewCardDetail(card));

  row.createSpan({ cls: "molbio-molecular-workbench-activity-glyph", text: workflowGlyph(card.kind) });
  const body = row.createDiv({ cls: "molbio-molecular-workbench-activity-row-body" });
  const line = body.createDiv({ cls: "molbio-molecular-workbench-activity-line" });
  line.createSpan({ cls: "molbio-molecular-workbench-activity-action", text: card.title });
  line.createSpan({ cls: "molbio-molecular-workbench-activity-detail", text: card.summary });

  const visibleCounts = workflowVisibleCounts(card);
  body.createDiv({
    cls: "molbio-molecular-workbench-activity-meta",
    text: [
      card.workflow,
      ...workflowScientificMetaParts(card),
      card.ranges.length > 0 ? `range ${card.ranges.join(", ")}` : null,
      visibleCounts.length > 0 ? visibleCounts.join(" | ") : null,
      card.specificity.length > 0 ? `specificity ${card.specificity.join("; ")}` : null,
    ].filter((part): part is string => !!part).join(" | "),
  });
  const chips = body.createDiv({ cls: "molbio-molecular-workbench-activity-chips" });
  if (card.warnings.length > 0) {
    renderWorkflowReviewChip(chips, {
      text: card.warningSummary,
      title: card.warningDetail,
      className: "molbio-molecular-workbench-activity-chip--warning",
      data: { warningCount: String(card.warnings.length) },
    });
  }
  if (card.status !== "succeeded" && card.status !== "ok") {
    renderWorkflowReviewChip(chips, {
      text: card.status,
      title: `Result status: ${card.status}`,
      data: { resultStatus: card.status },
    });
  }
  if (chips.childElementCount === 0) chips.remove();

  const side = row.createDiv({ cls: "molbio-molecular-workbench-activity-row-side" });
  renderWorkflowReviewActionButton(side, {
    label: card.primaryAction.label,
    title: `${card.primaryAction.label}: ${card.title}`,
    primary: true,
    onClick: () => {
      if (card.primaryAction.mode === "open-output") {
        opts.onOpenPath(card.primaryAction.outputPath);
        return;
      }
      opts.onRunCommand(card.primaryAction.commandId);
    },
  });
  for (const action of card.secondaryActions.filter((candidate) => candidate.mode !== "show-guidance")) {
    renderWorkflowReviewActionButton(side, {
      label: action.label,
      title: action.title,
      onClick: () => handleWorkflowReviewSecondaryAction(action, opts),
    });
  }
}

function renderWorkflowReviewChip(
  parent: HTMLElement,
  options: {
    text: string;
    title: string;
    className?: string;
    data?: Record<string, string>;
  },
): void {
  const chip = parent.createSpan({
    cls: `molbio-molecular-workbench-activity-chip${options.className ? ` ${options.className}` : ""}`,
    text: options.text,
    attr: {
      "aria-description": options.title,
      "data-full-text": options.title,
    },
  });
  for (const [key, value] of Object.entries(options.data ?? {})) {
    chip.dataset[key] = value;
  }
}

function renderWorkflowReviewActionButton(
  parent: HTMLElement,
  options: {
    label: string;
    title: string;
    primary?: boolean;
    onClick: () => void;
  },
): void {
  const button = parent.createEl("button", {
    cls: "molbio-molecular-workbench-comment-submit",
    attr: {
      type: "button",
      "aria-description": options.title,
      "data-full-text": options.title,
    },
  });
  button.createSpan({ text: compactActionLabel(options.label) });
  if (!options.primary) button.addClass("molbio-molecular-workbench-result-action");
  button.addEventListener("click", (event) => {
    event.stopPropagation();
    options.onClick();
  });
  button.addEventListener("keydown", (event) => event.stopPropagation());
}

function handleWorkflowReviewSecondaryAction(
  action: WorkbenchWorkflowReviewSecondaryAction,
  opts: Pick<RenderWorkbenchWorkflowReviewOptions, "onOpenPath" | "onRunCommand">,
): void {
  if (action.mode === "open-path" && action.path) {
    opts.onOpenPath(action.path);
    return;
  }
  if (action.mode === "run-command" && action.commandId) {
    opts.onRunCommand(action.commandId);
    return;
  }
  notify.ok(action.message ?? action.title);
}

function workflowReviewCardDetail(card: WorkbenchWorkflowReviewCard): string {
  return [
    `${card.title}: ${card.summary}`,
    `time: ${card.time}`,
    `source: ${card.sourceEntity}`,
    `workflow: ${card.workflow}`,
    `status: ${card.status}`,
    workflowOutputPathDetail(card.outputPaths),
    card.warningDetail,
    `undo: ${card.undoGuidance}`,
  ].filter((part) => part.length > 0).join("\n");
}

function workflowOutputPathDetail(paths: readonly WorkbenchWorkflowReviewOutputPath[]): string {
  if (paths.length === 0) return "No output path logged.";
  return paths.map((path) => `${path.label}: ${path.path}`).join("\n");
}

function workflowWarningSummary(warnings: readonly string[]): string {
  return warnings.length > 0
    ? `Warnings ${warnings.length.toLocaleString()}`
    : "Warnings 0";
}

function workflowUndoGuidance(card: Pick<WorkbenchWorkflowReviewCard, "kind" | "outputPaths" | "sourcePath">): string {
  const source = card.outputPaths.find((path) => path.kind === "source");
  const reviewable = card.outputPaths.find((path) => path.reviewable);
  const target = source ?? reviewable ?? card.outputPaths[0];
  const location = target ? `${target.label.toLowerCase()} ${target.path}` : `source note ${card.sourcePath}`;
  return `Open ${location}, then use Obsidian undo or file history to reverse this ${workflowTitle(card.kind).toLowerCase()} output. This review queue is non-destructive and never deletes files.`;
}

function workflowSecondaryActions(
  card: Pick<WorkbenchWorkflowReviewCard, "commandId" | "kind" | "outputPath" | "outputPaths" | "reportPath" | "sourcePath" | "undoGuidance">,
): WorkbenchWorkflowReviewSecondaryAction[] {
  const actions: WorkbenchWorkflowReviewSecondaryAction[] = [];
  const reviewTarget = card.outputPaths.find((path) =>
    path.reviewable && path.path !== card.outputPath,
  );
  if (reviewTarget) {
    actions.push({
      label: reviewTarget.kind === "source" ? "Open source" : `Review ${reviewTarget.label.toLowerCase()}`,
      title: `${reviewTarget.label}: ${reviewTarget.path}`,
      mode: "open-path",
      path: reviewTarget.path,
    });
  } else if (card.outputPath !== card.sourcePath) {
    actions.push({
      label: "Review setup",
      title: `Review ${workflowTitle(card.kind)} setup`,
      mode: "run-command",
      commandId: card.commandId,
    });
  }
  actions.push({
    label: "Undo guidance",
    title: card.undoGuidance,
    mode: "show-guidance",
    message: card.undoGuidance,
  });
  return actions;
}

function workflowOutputPaths(input: {
  outputPath: string;
  outputKind: WorkbenchWorkflowReviewOutputKind;
  sourcePath: string;
  reportPath?: string;
  reviewPath?: string;
  provenancePath?: string;
  artifactPaths: readonly string[];
}): WorkbenchWorkflowReviewOutputPath[] {
  const out: WorkbenchWorkflowReviewOutputPath[] = [];
  const seen = new Set<string>();
  const add = (
    kind: WorkbenchWorkflowReviewOutputKind,
    label: string,
    path: string | null | undefined,
    primary = false,
  ): void => {
    if (!path || seen.has(path)) return;
    seen.add(path);
    out.push({
      label,
      path,
      shortPath: shortenTranscriptArtifactPath(path),
      kind,
      primary,
      reviewable: kind === "source" || kind === "report" || label === "Review" || label === "Provenance",
    });
  };

  add(input.outputKind, workflowOutputLabel(input.outputKind), input.outputPath, true);
  add("report", "Review", input.reviewPath);
  add("report", "Report", input.reportPath);
  add("report", "Provenance", input.provenancePath);
  for (const path of input.artifactPaths) add("artifact", "Artifact", path);
  add("source", "Source", input.sourcePath);
  return out;
}

function workflowOutputLabel(kind: WorkbenchWorkflowReviewOutputKind): string {
  if (kind === "canvas") return "Canvas";
  if (kind === "note") return "Note";
  if (kind === "report") return "Report";
  if (kind === "source") return "Source";
  return "Output";
}

function workflowCardFromEntry(
  entry: ActivityEntry,
  kind: WorkbenchWorkflowReviewKind,
  opts: BuildWorkbenchWorkflowReviewCardsOptions,
  index: number,
): WorkbenchWorkflowReviewCard {
  const meta = entryMetadata(entry);
  const title = workflowTitle(kind);
  const reviewPath = firstString(meta, ["reviewPath"]);
  const explicitReportPath = firstString(meta, ["reportPath"]);
  const provenancePath = firstString(meta, ["provenancePath"]);
  const reportPath = firstString(meta, ["reviewPath", "reportPath", "provenancePath"]);
  const outputPath = resolveWorkflowOutputPath(entry, kind, opts.sourcePath, meta);
  const outputKind = workflowOutputKind(outputPath, opts.sourcePath, reportPath);
  const strategyWorkflow = kind === "cloning-strategy" ? strategyCanvasWorkflowForResult(entry, meta) : null;
  const cardTitle = strategyWorkflow ? strategyCanvasResultTitle(strategyWorkflow) : title;
  const ranges = inferWorkflowRanges(entry.detail, meta);
  const counts = uniqueWorkflowStrings([
    ...inferWorkflowCounts(entry.detail, kind, meta),
    ...(kind === "translation" || kind === "orf" ? translationContextDetailParts(meta) : []),
  ]);
  const specificity = kind === "primer-design" ? inferPrimerWorkflowSpecificity(entry, meta) : [];
  const warnings = inferWorkflowWarnings(entry, kind, meta);
  const enzymeSet = kind === "digest" ? enzymeList(entry, meta) : [];
  const cutCount = kind === "digest" ? workflowCountNumber(entry.detail, meta, ["cutCount", "cuts"], "cut") : null;
  const fragmentCount = kind === "digest" ? workflowCountNumber(entry.detail, meta, ["fragmentCount", "fragments"], "fragment") : null;
  const commandId = commandForWorkflowKind(kind);
  const outputPaths = workflowOutputPaths({
    outputPath,
    outputKind,
    sourcePath: opts.sourcePath,
    reviewPath,
    reportPath: explicitReportPath,
    provenancePath,
    artifactPaths: stringList(meta, ["artifactPaths"]),
  });
  const undoGuidance = workflowUndoGuidance({ kind, outputPaths, sourcePath: opts.sourcePath });
  const primaryLabel = primaryWorkflowLabel(kind, outputPath, opts.sourcePath);
  const primaryAction: WorkbenchWorkflowReviewPrimaryAction = {
    label: primaryLabel,
    commandId,
    outputPath,
    mode: outputPath && outputPath !== opts.sourcePath ? "open-output" : "run-review",
  };
  const sourceEntity = (kind === "genbank-export" || kind === "fasta-export")
    ? opts.sourceEntity
    : firstString(meta, ["displayName", "fullOutputName", "sourceEntity", "sourceName"]) ?? opts.sourceEntity;
  return {
    id: entry.id ?? `${kind}:${entry.time}:${index}`,
    kind,
    title: cardTitle,
    sourceEntity,
    sourcePath: opts.sourcePath,
    summary: entry.detail || cardTitle,
    ranges,
    counts,
    specificity,
    warnings,
    enzymeSet,
    cutCount,
    fragmentCount,
    outputPath,
    outputKind,
    outputPaths,
    warningSummary: workflowWarningSummary(warnings),
    warningDetail: warningDetail(warnings),
    undoGuidance,
    workflow: strategyWorkflow ? strategyCanvasWorkbenchWorkflowLabel(strategyWorkflow) : workflowTitle(kind),
    reportPath,
    status: firstString(meta, ["resultStatus", "status"]) ?? (warnings.length > 0 ? "warning" : "succeeded"),
    time: entry.time,
    commandId,
    primaryLabel,
    primaryAction,
    secondaryActions: workflowSecondaryActions({
      commandId,
      kind,
      outputPath,
      outputPaths,
      reportPath,
      sourcePath: opts.sourcePath,
      undoGuidance,
    }),
  };
}

function inferWorkflowKind(entry: ActivityEntry): WorkbenchWorkflowReviewKind | null {
  const meta = entryMetadata(entry);
  const action = entry.action.toLowerCase();
  const operation = operationNameForResult(entry, meta).toLowerCase();
  if (isStrategyCanvasActivity(entry, meta)) return "cloning-strategy";
  if (action === "digest" || operation === "digest") return "digest";
  if (action === "primer-design" || operation === "primer-design") return "primer-design";
  if (action === "find-orfs" || action === "orf" || operation === "find-orfs" || operation === "orf") return "orf";
  if (
    action === "translate"
    || action === "translation"
    || action === "translate-sequence"
    || operation === "translate"
    || operation === "translation"
    || operation === "translate-sequence"
  ) return "translation";
  if (action === "import-genbank" || operation === "import-genbank") return "genbank-import";
  if (action === "export-genbank" || operation === "export-genbank") return "genbank-export";
  if (action === "import-fasta" || operation === "import-fasta") return "fasta-import";
  if (action === "export-fasta" || operation === "export-fasta") return "fasta-export";
  if (
    action === "canvas-strategy"
    || action === "strategy-canvas"
    || action === "create-cloning-canvas"
    || operation === "canvas_strategy_emit"
    || operation === "cloning-canvas"
    || operation === "canvas-cloning-strategy"
    || operation === "canvas_cloning_strategy"
    || operation === "strategy-canvas"
    || action === "assembly"
    || action === "ligation"
  ) {
    return "cloning-strategy";
  }
  return null;
}

function resolveWorkflowOutputPath(
  entry: ActivityEntry,
  kind: WorkbenchWorkflowReviewKind,
  sourcePath: string,
  meta: Record<string, unknown> = entryMetadata(entry),
): string {
  const arrowPath = parseWorkflowArrowOutputPath(entry.detail);
  const canvasPath = firstString(meta, ["canvasPath"]);
  if (kind === "cloning-strategy" && canvasPath) return canvasPath;
  if ((kind === "genbank-export" || kind === "fasta-export") && arrowPath) return arrowPath;
  if (kind === "cloning-strategy" && arrowPath && /\.canvas$/i.test(arrowPath)) return arrowPath;
  return firstString(meta, [
    "canvasPath",
    "outputNotePath",
    "reviewPath",
    "fragmentOutputPath",
    "digestOutputPath",
    "artifactPath",
    "exportPath",
    "reportPath",
    "outputPath",
    "path",
    "written",
    "createdPath",
    "filePath",
  ])
    ?? stringList(meta, ["artifactPaths", "outputPaths", "artifacts"])[0]
    ?? parseWorkflowCanvasOutputPath(entry.detail)
    ?? arrowPath
    ?? sourcePath;
}

function parseWorkflowArrowOutputPath(detail: string): string | null {
  const match = detail.match(/(?:\u2192|->)\s+(.+?)(?:\s+\(|$)/);
  const raw = match?.[1]?.trim();
  if (!raw) return null;
  return raw.replace(/^["']|["']$/g, "");
}

function parseWorkflowCanvasOutputPath(detail: string): string | null {
  const match = detail.match(/\b(?:canvas|output|path|created|written|saved)\b[^()\n]*?([^\s()]+\.canvas)\b/i);
  return match?.[1]?.replace(/^["']|["']$/g, "") ?? null;
}

function inferWorkflowRanges(detail: string, meta: Record<string, unknown> = {}): string[] {
  return uniqueWorkflowStrings([
    ...rangeList(meta),
    ...(detail.match(/\b\d{1,9}\.\.\d{1,9}\b/g) ?? []),
  ]);
}

function inferWorkflowCounts(
  detail: string,
  kind: WorkbenchWorkflowReviewKind,
  meta: Record<string, unknown> = {},
): string[] {
  const counts: string[] = [];
  if (kind === "primer-design") {
    const pairCount = firstNumber(meta, ["primerPairCount", "primerPairs", "pairCount"]);
    const primerCount = firstNumber(meta, ["primerCount", "primers", "sequencingPrimerCount"]);
    if (pairCount != null) counts.push(countLabel(pairCount, "primer pair", "primer pairs"));
    if (primerCount != null) counts.push(countLabel(primerCount, "primer", "primers"));
  }

  const patterns: Array<[RegExp, string]> = [
    [/(\d[\d,]*)\s+fragment/i, "fragments"],
    [/(\d[\d,]*)\s+cut/i, "cuts"],
    [/(\d[\d,]*)\s+primer pair/i, "primer pairs"],
    [/(\d[\d,]*)\s+sequencing primer/i, "sequencing primers"],
    [/(\d[\d,]*)\s+feature/i, "features"],
    [/(\d[\d,]*)\s+orf/i, "ORFs"],
    [/(\d[\d,]*)\s+aa/i, "aa"],
    [/(\d[\d,]*)\s+node/i, "nodes"],
    [/(\d[\d,]*)\s+warning/i, "warnings"],
    [/(\d[\d,]*)\s+bp/i, "bp"],
  ];
  if (kind === "digest") {
    const cutCount = workflowCountNumber(detail, meta, ["cutCount", "cuts"], "cut");
    const fragmentCount = workflowCountNumber(detail, meta, ["fragmentCount", "fragments"], "fragment");
    if (cutCount != null) counts.push(countLabel(cutCount, "cut", "cuts"));
    if (fragmentCount != null) counts.push(countLabel(fragmentCount, "fragment", "fragments"));
  }
  for (const [pattern, label] of patterns) {
    const match = detail.match(pattern);
    if (match?.[1]) {
      const n = Number.parseInt(match[1].replace(/,/g, ""), 10);
      counts.push(countLabel(n, label.replace(/s$/, ""), label));
    }
  }
  const nodeCount = firstNumber(meta, ["nodeCount", "nodes"]);
  if (nodeCount != null) counts.push(countLabel(nodeCount, "node", "nodes"));
  const edgeCount = firstNumber(meta, ["edgeCount", "edges"]);
  if (edgeCount != null) counts.push(countLabel(edgeCount, "edge", "edges"));
  const warningCount = firstNumber(meta, ["warningCount", "warningsCount"]);
  if (warningCount != null) counts.push(countLabel(warningCount, "warning", "warnings"));
  const fragmentCount = firstNumber(meta, ["fragmentCount", "fragments"]);
  if (fragmentCount != null) counts.push(countLabel(fragmentCount, "fragment", "fragments"));
  const primerCount = firstNumber(meta, ["primerPairCount", "primerPairs"]);
  if (primerCount != null) counts.push(countLabel(primerCount, "primer pair", "primer pairs"));
  if (counts.length === 0 && kind === "genbank-export") counts.push("GenBank artifact");
  if (counts.length === 0 && kind === "fasta-export") counts.push("FASTA artifact");
  return uniqueWorkflowStrings(counts);
}

function inferWorkflowWarnings(
  entry: ActivityEntry,
  kind: WorkbenchWorkflowReviewKind,
  meta: Record<string, unknown> = entryMetadata(entry),
): string[] {
  const status = (firstString(meta, ["resultStatus", "status"]) ?? "").toLowerCase();
  const detailMatch = entry.detail.match(/(\d[\d,]*)\s+warning/i);
  const metadataWarningCount = firstNumber(meta, ["warningCount", "warningsCount"]);
  const warningCount = metadataWarningCount
    ?? (detailMatch?.[1] ? Number.parseInt(detailMatch[1].replace(/,/g, ""), 10) : 0);
  const warnings = [
    ...warningList(meta),
    ...(kind === "primer-design"
      ? [
        ...stringList(meta, ["primerWarnings", "specificityWarnings", "offTargetWarnings"]),
        ...primerWarningSummaryList(entry, meta),
      ]
      : []),
  ];
  if (status.includes("warning") || status.includes("partial")) warnings.push("completed with warnings");
  if (Number.isFinite(warningCount) && warningCount > 0) warnings.push(`${warningCount} reported`);
  return uniqueWorkflowStrings(warnings);
}

function workflowCountNumber(
  detail: string,
  meta: Record<string, unknown>,
  keys: readonly string[],
  noun: string,
): number | null {
  const explicit = firstNumber(meta, keys);
  if (explicit != null) return explicit;
  const match = detail.match(new RegExp(`(\\d[\\d,]*)\\s+${noun}`, "i"));
  if (!match?.[1]) return null;
  const parsed = Number.parseInt(match[1].replace(/,/g, ""), 10);
  return Number.isFinite(parsed) ? parsed : null;
}

function workflowScientificMetaParts(card: WorkbenchWorkflowReviewCard): string[] {
  if (card.kind !== "digest") return [];
  return [
    card.enzymeSet.length > 0 ? `enzymes ${card.enzymeSet.join(", ")}` : null,
    card.cutCount != null ? countLabel(card.cutCount, "cut", "cuts") : null,
    card.fragmentCount != null ? countLabel(card.fragmentCount, "fragment", "fragments") : null,
  ].filter((part): part is string => !!part);
}

function workflowVisibleCounts(card: WorkbenchWorkflowReviewCard): string[] {
  if (card.kind !== "digest") return card.counts;
  return card.counts.filter((count) => {
    if (card.cutCount != null && /^\d[\d,]*\s+cuts?$/i.test(count)) return false;
    if (card.fragmentCount != null && /^\d[\d,]*\s+fragments?$/i.test(count)) return false;
    return true;
  });
}

function inferPrimerWorkflowSpecificity(
  entry: ActivityEntry,
  meta: Record<string, unknown> = entryMetadata(entry),
): string[] {
  const detail = entry.detail;
  const parsed: string[] = [];
  const specificityAfterLabel = detail.match(/\bspecificity(?:\s+score)?\s*[:=]?\s*(\d+(?:\.\d+)?)\s*%/i);
  const specificityBeforeLabel = detail.match(/\b(\d+(?:\.\d+)?)\s*%\s+specificity\b/i);
  const specificity = specificityAfterLabel?.[1] ?? specificityBeforeLabel?.[1];
  if (specificity) parsed.push(`score ${formatPercentScore(Number.parseFloat(specificity))}`);

  const offTargets = detail.match(/\b(\d[\d,]*)\s+(?:dangerous\s+)?off[- ]targets?\b/i);
  if (offTargets?.[1]) {
    const count = Number.parseInt(offTargets[1].replace(/,/g, ""), 10);
    if (Number.isFinite(count)) parsed.push(`${count.toLocaleString()} off-target${count === 1 ? "" : "s"}`);
  }

  return uniqueWorkflowStrings([
    ...primerSpecificityList(meta),
    ...parsed,
  ]);
}

function workflowTitle(kind: WorkbenchWorkflowReviewKind): string {
  switch (kind) {
    case "digest":
      return "Digest";
    case "primer-design":
      return "Primer Design";
    case "genbank-import":
      return "GenBank Import";
    case "genbank-export":
      return "GenBank Export";
    case "fasta-import":
      return "FASTA Import";
    case "fasta-export":
      return "FASTA Export";
    case "cloning-strategy":
      return "Cloning Strategy";
    case "translation":
      return "Translation";
    case "orf":
      return "ORF Review";
  }
}

function commandForWorkflowKind(kind: WorkbenchWorkflowReviewKind): string {
  switch (kind) {
    case "digest":
      return "simulate-digest";
    case "primer-design":
      return "design-primers";
    case "genbank-import":
      return "import-genbank";
    case "genbank-export":
      return "export-genbank";
    case "fasta-import":
      return "import-fasta";
    case "fasta-export":
      return "export-fasta";
    case "cloning-strategy":
      return "emit-strategy-canvas";
    case "translation":
      return "open-plasmid-panel";
    case "orf":
      return "find-orfs";
  }
}

function primaryWorkflowLabel(kind: WorkbenchWorkflowReviewKind, outputPath: string, sourcePath: string): string {
  if (kind === "digest") return "Review digest";
  const outputKind = workflowOutputKind(outputPath, sourcePath);
  if (outputKind === "canvas") return "Open canvas";
  if (outputKind === "report") return "Open report";
  if (outputKind !== "source") return "Open output";
  return "Review";
}

function workflowOutputKind(
  outputPath: string,
  sourcePath: string,
  reviewPath?: string,
): WorkbenchWorkflowReviewCard["outputKind"] {
  if (!outputPath || outputPath === sourcePath) return "source";
  if (/\.canvas$/i.test(outputPath)) return "canvas";
  if (reviewPath && outputPath === reviewPath) return "report";
  if (/\.md$/i.test(outputPath)) return "note";
  return "artifact";
}

function workflowGlyph(kind: WorkbenchWorkflowReviewKind): string {
  switch (kind) {
    case "digest":
      return "D";
    case "primer-design":
      return "P";
    case "genbank-import":
      return "I";
    case "genbank-export":
      return "E";
    case "fasta-import":
      return "F";
    case "fasta-export":
      return "F";
    case "cloning-strategy":
      return "C";
    case "translation":
      return "T";
    case "orf":
      return "O";
  }
}

function uniqueWorkflowStrings(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    const clean = value.trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}
