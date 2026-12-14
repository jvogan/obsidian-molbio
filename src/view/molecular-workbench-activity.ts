import { openAgentRuns } from "../agent-run-navigation";
import { setIcon, TFile, type App } from "obsidian";
import {
  actionGlyph,
  actionLabel,
  logActivity,
  readActivityAsync,
  relativeTime,
  type ActivityEntry,
} from "./activity-log";
import {
  activityWhen,
  buildMolecularWorkbenchTranscriptRow,
  buildMolecularWorkbenchResultCards,
  renderMolecularWorkbenchResultDetailList,
  renderMolecularWorkbenchResultDetails,
  sequenceEditSentence,
  type WorkbenchOperationTranscriptRow,
  type WorkbenchTranscriptArtifact,
  type WorkbenchTranscriptOutcome,
} from "./molecular-workbench-results";
import { notify } from "../util/notify";
import { revealWorkbenchFile } from "./molecular-workbench-navigation";
import { readResultSourceObservations, readResultParentIdPaths } from "./result-source-check";
import type { ResultSourceObservation } from "../result-source-revision";

const COMMENT_MAX_LENGTH = 1200;
let commentComposerLabelCounter = 0;
let artifactListIdCounter = 0;

// Rows whose full artifact list the user opened stay open, and the
// artifact control that had focus keeps it, when an agent write re-renders
// the rail. Keys are "<note path>\0<entry id>"; the set is bounded.
const EXPANDED_ARTIFACT_LIST_LIMIT = 200;
const expandedArtifactLists = new Set<string>();
let focusedArtifactControl: { rowKey: string; control: string } | null = null;

export type MolecularWorkbenchActivityRailMode = "combined" | "activity" | "comments";

export interface MolecularWorkbenchCommentDraft {
  text: string;
  saving: boolean;
  status: "idle" | "saved" | "failed";
}

export interface MolecularWorkbenchActivityRailOptions {
  app: App;
  file: TFile | null;
  entityName: string;
  mode?: MolecularWorkbenchActivityRailMode;
  commentDraft?: MolecularWorkbenchCommentDraft;
  onChanged?: () => void;
}

export function renderMolecularWorkbenchActivityRail(
  parent: HTMLElement,
  options: MolecularWorkbenchActivityRailOptions,
): void {
  const mode = options.mode ?? "combined";
  const section = parent.createEl("section", {
    cls: `molbio-molecular-workbench-activity molbio-molecular-workbench-activity--${mode}`,
    attr: {
      "aria-description": activitySectionAriaLabel(mode),
      "data-full-text": activitySectionAriaLabel(mode),
    },
  });

  if (options.file) {
    void readActivityAsync(options.app, options.file).then(async (entries) => {
      if (!section.isConnected) return;
      const displayed = mode === "comments" ? [] : buildMolecularWorkbenchResultCards(entries, { limit: entries.length });
      const sources = displayed.flatMap((card) => card.sourceRevisions);
      // Comments have no result-source cards. Avoid an unnecessary async turn
      // here so a background activity refresh can restore the live composer,
      // selection, and focus in the same continuation that captured them.
      const observations = sources.length > 0
        ? await readResultSourceObservations(options.app, sources)
        : undefined;
      const legacyIds = mode === "comments" ? [] : entries.flatMap((entry) =>
        !entry.metadata?.parentPaths?.length && !entry.metadata?.sourceRevision && !entry.metadata?.sourceRevisions?.length
          ? entry.metadata?.parentNoteIds ?? [] : []);
      const parentIdPaths = legacyIds.length ? await readResultParentIdPaths(options.app, legacyIds) : undefined;
      if (!section.isConnected) return;
      const focusedComment = captureFocusedComment(section);
      section.empty();
      renderMolecularWorkbenchActivityRailEntries(section, options, mode, entries, observations, parentIdPaths);
      restoreFocusedComment(section, focusedComment);
    });
    return;
  }
  renderMolecularWorkbenchActivityRailEntries(section, options, mode, []);
}

interface FocusedCommentState {
  start: number;
  end: number;
  direction: "forward" | "backward" | "none";
}

function captureFocusedComment(section: HTMLElement): FocusedCommentState | null {
  const input = section.querySelector<HTMLTextAreaElement>(".molbio-molecular-workbench-comment-input");
  if (!input || section.ownerDocument.activeElement !== input) return null;
  return {
    start: input.selectionStart,
    end: input.selectionEnd,
    direction: input.selectionDirection ?? "none",
  };
}

function restoreFocusedComment(section: HTMLElement, state: FocusedCommentState | null): void {
  if (!state) return;
  const input = section.querySelector<HTMLTextAreaElement>(".molbio-molecular-workbench-comment-input");
  if (!input) return;
  input.focus({ preventScroll: true });
  input.setSelectionRange(state.start, state.end, state.direction);
}

function renderMolecularWorkbenchActivityRailEntries(
  section: HTMLElement,
  options: MolecularWorkbenchActivityRailOptions,
  mode: MolecularWorkbenchActivityRailMode,
  entries: ActivityEntry[],
  sourceObservations?: ReadonlyMap<string, ResultSourceObservation>,
  parentIdPaths?: ReadonlyMap<string, string>,
): void {
  // The rail's tab already names the panel, so neither list repeats its name or count in a header.
  if (mode !== "comments") {
    // Content-width and left-aligned (the section is a grid): a full-width grey bar read as the panel's headline.
    const runs = section.createEl("button", {
      cls: "molbio-molecular-workbench-activity-runs",
      text: "Agent runs",
      attr: { type: "button" },
    });
    runs.addEventListener("click", () => {
      void openAgentRuns(options.app);
    });
    const activityEntries = mode === "activity"
      ? entries.filter((entry) => entry.action !== "comment")
      : entries;
    if (mode === "combined") renderCommentComposer(section, options);
    renderActivityEntries(section, activityEntries, options, {
      emptyText: "No local activity.",
      sourceObservations,
      parentIdPaths,
    });
    return;
  }

  const commentEntries = entries.filter((entry) => entry.action === "comment");
  renderCommentComposer(section, options);
  renderActivityEntries(section, commentEntries, options, {
    emptyText: "No comments.",
  });
}

function activitySectionAriaLabel(mode: MolecularWorkbenchActivityRailMode): string {
  if (mode === "activity") return "Activity and provenance";
  if (mode === "comments") return "Comments";
  return "Activity, provenance, and comments";
}

function renderCommentComposer(
  parent: HTMLElement,
  options: MolecularWorkbenchActivityRailOptions,
): void {
  const draft: MolecularWorkbenchCommentDraft = options.commentDraft
    ?? { text: "", saving: false, status: "idle" };
  const composer = parent.createDiv({ cls: "molbio-molecular-workbench-comment-composer" });
  const inputId = `molbio-workbench-comment-input-${++commentComposerLabelCounter}`;
  composer.createEl("label", {
    cls: "molbio-sr-only",
    text: `Comment on ${options.entityName}`,
    attr: { for: inputId },
  });
  const textarea = document.createElement("textarea");
  textarea.id = inputId;
  textarea.className = "molbio-molecular-workbench-comment-input";
  textarea.rows = 2;
  textarea.maxLength = COMMENT_MAX_LENGTH;
  textarea.placeholder = "Add a comment";
  textarea.value = draft.text;
  textarea.disabled = !options.file;
  composer.appendChild(textarea);

  const footer = composer.createDiv({ cls: "molbio-molecular-workbench-comment-footer" });
  const status = footer.createSpan({
    cls: "molbio-molecular-workbench-comment-status",
    attr: { role: "status", "aria-live": "polite" },
  });
  const submit = footer.createEl("button", {
    cls: "molbio-molecular-workbench-comment-submit",
    attr: {
      type: "button",
    },
  });
  setIcon(submit.createSpan(), "message-square-plus");
  submit.createSpan({ text: "Add comment" });
  const syncState = (): void => {
    submit.disabled = draft.saving || !options.file || textarea.value.trim().length === 0;
    status.setText(
      draft.saving ? "Saving…"
        : draft.status === "failed" ? "Save failed"
          : draft.status === "saved" ? "Saved"
            : options.file ? "" : "Open a plasmid note",
    );
  };
  const save = async (): Promise<void> => {
    const submittedText = textarea.value;
    const detail = submittedText.trim();
    if (!options.file || detail.length === 0 || draft.saving) return;
    draft.text = submittedText;
    draft.saving = true;
    syncState();
    try {
      const persisted = await logActivity(options.app, options.file, "comment", detail, "user", {
        actorClient: "molecular-workbench",
        resultStatus: "note",
      });
      if (persisted !== true) {
        draft.status = "failed";
        return;
      }
      // A refresh can replace this composer while the write is pending, and
      // the user can already be writing their next comment in its replacement.
      if (draft.text === submittedText) {
        draft.text = "";
        textarea.value = "";
        draft.status = "saved";
      } else {
        draft.status = "idle";
      }
    } catch (err) {
      draft.status = "failed";
      notify.error("Could not save comment", err instanceof Error ? err : new Error(String(err)));
    } finally {
      draft.saving = false;
      syncState();
      // Refresh the current composer as well when this one was detached by a
      // background update. Shared saving state prevents duplicate submissions.
      options.onChanged?.();
    }
  };

  textarea.addEventListener("input", () => {
    draft.text = textarea.value;
    draft.status = "idle";
    syncState();
  });
  textarea.addEventListener("keydown", (event) => {
    if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
      event.preventDefault();
      void save();
    }
  });
  submit.addEventListener("click", () => {
    void save();
  });
  syncState();
}

/** The log writes an Undo or a Redo as its own "edit" entry: "Undo: <what>" or "Redo: <what>". */
function reversalWord(entry: ActivityEntry): "Undone" | "Redone" | null {
  if (entry.action !== "edit") return null;
  return entry.detail.startsWith("Undo: ") ? "Undone" : entry.detail.startsWith("Redo: ") ? "Redone" : null;
}

/** Actions whose writes land on the note's undo stack, so an Undo can reverse them. */
const UNDOABLE_ACTIONS: ReadonlySet<string> = new Set([
  "edit", "add-feature", "edit-feature", "delete-feature", "auto-annotate", "sequence-edit", "agent-write",
]);
/** The two "edit" entries the note's undo stack never holds: converted note references and an added record type. */
const NOT_UNDOABLE_EDIT = /^(?:Update note references|Added record type)/;

/** Match targets written in the log, never just their inferred stack position. */
function reversalMatches(target: ActivityEntry, reversal: ActivityEntry): boolean {
  const detail = reversal.detail.slice("Undo: ".length);
  if (detail && target.detail === detail) return true;
  const sequenceTarget = (text: string): string | null => {
    // Sequence saves include length/feature notices; Undo names the operation and full range.
    const range = /^(Replace|Delete|Reverse-complement|Insert) sequence((?: before| after)?) (\d+\.\.\d+)(?:$| \()/i.exec(text);
    if (range) return `${range[1].toLowerCase()}${range[2].toLowerCase()} ${range[3]}`;
    // Workbench replacements name the bases instead: "replaced 101..106 (GCCGGC→GAATTC).".
    const replaced = /^replaced (\d+\.\.\d+) \([A-Z]+→[A-Z]*\)\.$/i.exec(text);
    if (replaced) return `replace ${replaced[1]}`;
    const typed = /^typed ([A-Z]+) at (\d+)(?:$| \()/i.exec(text);
    return typed ? `typed ${typed[1].toUpperCase()} at ${typed[2]}` : null;
  };
  const candidate = sequenceTarget(target.detail);
  return candidate !== null && candidate === sequenceTarget(detail);
}

export interface ActivityRowGroup {
  entry: ActivityEntry;
  /** The Undo and Redo entries that reversed this edit, oldest first. */
  reversals: ActivityEntry[];
}

/**
 * Entries arrive newest first. Replay them oldest first the way the note's undo stack ran: an Undo
 * reverses the edit on top of the stack and a Redo applies the last one undone again, only when the
 * record names that edit candidate's target. Missing or mismatched edit targets keep their own rows
 * and leave the stacks alone. Other actions track stack position but always keep separate rows,
 * including their reversals. No entry is changed, dropped or reordered; the log on disk is not touched.
 */
export function groupActivityReversals(entries: readonly ActivityEntry[]): ActivityRowGroup[] {
  const attached = new Map<ActivityEntry, ActivityEntry[]>();
  const folded = new Set<ActivityEntry>();
  const applied: ActivityEntry[] = [];
  const undone: ActivityEntry[] = [];
  const attach = (target: ActivityEntry, reversal: ActivityEntry): void => {
    if (target.action !== "edit") return;
    attached.set(target, [...(attached.get(target) ?? []), reversal]);
    folded.add(reversal);
  };
  for (const entry of [...entries].reverse()) {
    const word = reversalWord(entry);
    if (word === "Undone") {
      const target = applied.at(-1);
      if (target && (target.action !== "edit" || reversalMatches(target, entry))) { applied.pop(); undone.push(target); attach(target, entry); }
    } else if (word === "Redone") {
      const target = undone.at(-1);
      if (target && (target.action !== "edit" || reversalMatches(target, entry))) { undone.pop(); applied.push(target); attach(target, entry); }
    } else if (UNDOABLE_ACTIONS.has(entry.action) && !(entry.action === "edit" && NOT_UNDOABLE_EDIT.test(entry.detail))) {
      applied.push(entry);
      undone.length = 0;
    }
  }
  return entries.filter((entry) => !folded.has(entry)).map((entry) => ({ entry, reversals: attached.get(entry) ?? [] }));
}

/** "Undone 8 min. ago · Redone 7 min. ago" for the row, and the same with dates for its tooltip and description. */
function reversalSummary(reversals: readonly ActivityEntry[], now: number): { text: string; full: string } {
  const shown = reversals.slice(-4);
  const earlier = reversals.length - shown.length;
  return {
    // A non-breaking space inside each phrase lets the line wrap only between "Undone 8 min. ago" and "Redone ...".
    text: [earlier > 0 ? `${earlier} earlier` : "", ...shown.map((entry) => `${reversalWord(entry)} ${relativeTime(entry.time, now)}`.replace(/ /g, "\u00a0"))]
      .filter(Boolean).join(" · "),
    full: reversals.map((entry) => `${reversalWord(entry)} ${activityWhen(entry.time, now)}`).join("; "),
  };
}

function renderActivityEntries(
  parent: HTMLElement,
  entries: ActivityEntry[],
  options: MolecularWorkbenchActivityRailOptions,
  renderOptions: {
    emptyText: string;
    sourceObservations?: ReadonlyMap<string, ResultSourceObservation>;
    parentIdPaths?: ReadonlyMap<string, string>;
  },
): void {
  if (!options.file) {
    parent.createDiv({
      cls: "molbio-molecular-workbench-activity-empty",
      text: "No active source note.",
    });
    return;
  }

  if (entries.length === 0) {
    parent.createDiv({
      cls: "molbio-molecular-workbench-activity-empty",
      text: renderOptions.emptyText,
    });
    return;
  }

  const list = parent.createEl("ul", { cls: "molbio-molecular-workbench-activity-list" });
  const now = Date.now();
  for (const { entry, reversals } of groupActivityReversals(entries)) {
    const transcript = buildMolecularWorkbenchTranscriptRow(entry);
    const [result] = buildMolecularWorkbenchResultCards([entry], {
      sourcePath: options.file?.path ?? null,
      entityName: options.entityName,
      sourceObservations: renderOptions.sourceObservations,
      parentIdPaths: renderOptions.parentIdPaths,
      now,
    });
    const row = list.createEl("li", { cls: "molbio-molecular-workbench-activity-row" });
    if (transcript.origin.id !== "user") row.addClass("molbio-molecular-workbench-activity-row--agent");
    row.addClass(`molbio-molecular-workbench-activity-row--origin-${transcript.origin.id}`);
    row.addClass(`molbio-molecular-workbench-activity-row--status-${transcript.outcome.tone}`);
    row.dataset.origin = transcript.origin.id;
    row.dataset.operationOrigin = transcript.origin.id;
    row.dataset.outcome = transcript.outcome.tone;
    row.dataset.resultStatus = transcript.outcome.resultStatus ?? "";
    row.dataset.validationStatus = transcript.outcome.validationStatus ?? "";
    row.dataset.artifactCount = String(transcript.artifacts.length);
    row.dataset.artifactKinds = transcript.artifacts.map((artifact) => artifact.kind).join(",");
    row.setAttribute("tabindex", "0");
    row.setAttribute("role", "button");
    row.setAttribute("aria-expanded", "false");
    row.dataset.fullText = transcript.detailText;
    const detail = entry.action === "sequence-edit" ? agentSequenceEditDetail(entry) : entry.detail;
    const reversed = reversals.length > 0 ? reversalSummary(reversals, now) : null;
    row.setAttribute("aria-description", [activityAriaLabel(entry, now, transcript, detail), reversed?.full].filter(Boolean).join(", "));
    const toggleDetails = (): void => {
      const expanded = !row.classList.contains("is-expanded");
      row.classList.toggle("is-expanded", expanded);
      row.setAttribute("aria-expanded", String(expanded));
    };
    row.addEventListener("click", toggleDetails);
    row.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      toggleDetails();
    });

    row.createSpan({
      cls: "molbio-molecular-workbench-activity-glyph",
      text: actionGlyph(entry.action),
      attr: { "aria-hidden": "true" },
    });

    // A comment is read back in full: its text wraps on its own lines under
    // the label instead of sharing the label's clipped line, and it carries
    // no origin or result chips unless an agent wrote it.
    const isComment = entry.action === "comment";
    const body = row.createDiv({ cls: "molbio-molecular-workbench-activity-row-body" });
    const line = body.createDiv({ cls: "molbio-molecular-workbench-activity-line" });
    line.createSpan({
      cls: "molbio-molecular-workbench-activity-action",
      text: rowActionLabel(entry.action),
    });
    if (entry.detail && isComment) {
      body.createDiv({
        cls: "molbio-molecular-workbench-activity-comment-text",
        text: entry.detail,
      });
    } else if (detail) {
      line.createSpan({
        cls: "molbio-molecular-workbench-activity-detail",
        text: detail,
        attr: { title: detail },
      });
    }
    // An Undo or Redo is its own record in the log; here it sits under the edit it reversed.
    if (reversed) {
      row.dataset.reversalCount = String(reversals.length);
      body.createDiv({
        cls: "molbio-molecular-workbench-activity-reversals",
        text: reversed.text,
        attr: { "aria-label": reversed.full, "data-full-text": reversed.full },
      });
    }
    const chips = body.createDiv({ cls: "molbio-molecular-workbench-activity-chips" });
    const writtenHere = transcript.origin.id === "user" || transcript.origin.id === "local-workbench";
    if (isComment ? !writtenHere : transcript.origin.id !== "user") {
      renderTranscriptChip(chips, {
        text: transcript.origin.label,
        title: transcript.origin.detail,
        className: `molbio-molecular-workbench-activity-chip--origin molbio-molecular-workbench-activity-chip--origin-${transcript.origin.id}`,
        data: { origin: transcript.origin.id },
      });
    }
    if (!isComment && transcript.outcome.tone !== "ok") {
      renderTranscriptChip(chips, {
        text: outcomeChipText(transcript.outcome),
        title: outcomeTitle(transcript.outcome),
        className: `molbio-molecular-workbench-activity-chip--outcome molbio-molecular-workbench-activity-chip--${transcript.outcome.tone}`,
        data: {
          outcome: transcript.outcome.tone,
          resultStatus: transcript.outcome.resultStatus ?? "",
          validationStatus: transcript.outcome.validationStatus ?? "",
        },
      });
    }
    if (transcript.outcome.validationStatus) {
      renderTranscriptChip(chips, {
        text: `Validation ${transcript.outcome.validationStatus}`,
        title: `Validation status: ${transcript.outcome.validationStatus}`,
        className: "molbio-molecular-workbench-activity-chip--validation",
        data: { validationStatus: transcript.outcome.validationStatus },
      });
    }
    if (!result && transcript.artifactOverflow > 0) {
      renderTranscriptChip(chips, {
        text: `Artifacts ${transcript.artifacts.length.toLocaleString()}`,
        title: `${transcript.artifacts.length.toLocaleString()} operation artifact${transcript.artifacts.length === 1 ? "" : "s"}`,
        className: "molbio-molecular-workbench-activity-chip--artifacts",
        data: { artifactCount: String(transcript.artifacts.length) },
      });
    }
    if (chips.childElementCount === 0) chips.remove();

    // Raw payloads, hashes and revisions are audit data: under Details, not in the row.
    const isAudit = (part: string) => /^[[{]|sha256:|\b[0-9a-f]{40,}\b/i.test(part);
    const meta = transcript.detailParts.filter((part) => !isAudit(part));
    const audit = [...transcript.detailParts.filter(isAudit).map((value) => ({ label: "Record", value, mono: true })),
      ...Object.entries(entry.metadata?.hashes ?? {}).map(([label, value]) => ({ label, value, mono: true }))];
    result?.details.push(...audit);
    if (meta.length > 0) {
      body.createDiv({
        cls: "molbio-molecular-workbench-activity-meta",
        text: meta.join(" · "),
      });
    }

    if (!result && transcript.visibleArtifacts.length > 0) {
      renderTranscriptArtifacts(body, transcript, options, activityRowKey(options, entry));
    }

    // The log is the primary list. Result evidence belongs to this event,
    // rather than a second list that repeats its title and summary.
    if (!result && audit.length > 0) {
      const evidence = body.createEl("details", { cls: "molbio-molecular-workbench-result-disclosure" });
      evidence.addEventListener("click", (event) => event.stopPropagation());
      evidence.addEventListener("keydown", (event) => event.stopPropagation());
      evidence.createEl("summary", { text: "Details" });
      renderMolecularWorkbenchResultDetailList(evidence, audit);
    }
    if (result) {
      const evidence = body.createDiv({ cls: "molbio-molecular-workbench-activity-evidence" });
      evidence.addEventListener("click", (event) => event.stopPropagation());
      evidence.addEventListener("keydown", (event) => event.stopPropagation());
      renderMolecularWorkbenchResultDetails(evidence, result, {
        app: options.app,
        sourceFile: options.file,
      });
      const rowKey = activityRowKey(options, entry);
      const disclosure = evidence.querySelector<HTMLDetailsElement>(".molbio-molecular-workbench-result-disclosure");
      if (disclosure) {
        const disclosureKey = `${rowKey}\u0000result-details`;
        disclosure.open = expandedArtifactLists.has(disclosureKey);
        const remember = () => {
          if (disclosure.open) rememberExpandedArtifactList(disclosureKey);
          else expandedArtifactLists.delete(disclosureKey);
        };
        disclosure.addEventListener("toggle", remember);
        const summary = disclosure.querySelector<HTMLElement>("summary");
        if (summary) {
          trackArtifactFocus(summary, rowKey, "result-details");
          // Native toggling happens after click dispatch. Save it before the
          // async refresh continuation, even if the old DOM was removed.
          summary.addEventListener("click", () => queueMicrotask(remember));
        }
        disclosure.addEventListener("focusin", remember);
      }
      for (const control of Array.from(evidence.querySelectorAll<HTMLElement>("[data-artifact-path]"))) {
        trackArtifactFocus(control, rowKey, `artifact:${control.dataset.artifactPath}`);
      }
    }

    if (entry.action === "agent-terminal" && entry.id?.startsWith("agent-run-")) {
      const runId = entry.id.slice("agent-run-".length);
      const openRun = body.createEl("button", {
        cls: "molbio-molecular-workbench-comment-submit",
        text: "Open run",
        attr: { type: "button" },
      });
      openRun.addEventListener("click", (event) => {
        event.stopPropagation();
        void openAgentRuns(options.app, runId);
      });
    }
    const side = row.createDiv({ cls: "molbio-molecular-workbench-activity-row-side" });
  const time = side.createSpan({
      cls: "molbio-molecular-workbench-activity-time",
      text: relativeTime(entry.time, now),
    });
    time.setAttribute("aria-label", activityWhen(entry.time, now));
    time.dataset.fullText = entry.time;
    if (transcript.artifacts.length > 0) {
      renderTranscriptActions(side, transcript, options, !result);
    }
  }
  restoreFocusedArtifactControl(list);
}

function activityRowKey(options: MolecularWorkbenchActivityRailOptions, entry: ActivityEntry): string {
  return `${options.file?.path ?? ""}\u0000${entry.id ?? `${entry.time}|${entry.action}`}`;
}

/** Track the focused artifact control so a re-render can return focus to it. */
function trackArtifactFocus(control: HTMLElement, rowKey: string, key: string): void {
  control.dataset.artifactControl = key;
  control.dataset.activityRowKey = rowKey;
  control.addEventListener("focus", () => {
    focusedArtifactControl = { rowKey, control: key };
  });
  control.addEventListener("blur", () => {
    // A re-render removes the focused control without the user moving focus;
    // keep the record then. A real move elsewhere clears it.
    queueMicrotask(() => {
      if (control.isConnected && focusedArtifactControl?.rowKey === rowKey && focusedArtifactControl.control === key) {
        focusedArtifactControl = null;
      }
    });
  });
}

function restoreFocusedArtifactControl(list: HTMLElement): void {
  const target = focusedArtifactControl;
  if (!target) return;
  const doc = list.ownerDocument;
  const active = doc.activeElement;
  if (active && active !== doc.body && active.isConnected) return;
  const control = Array.from(list.querySelectorAll<HTMLElement>("[data-artifact-control]"))
    .find((el) => el.dataset.activityRowKey === target.rowKey && el.dataset.artifactControl === target.control);
  control?.focus({ preventScroll: true });
}

function rememberExpandedArtifactList(rowKey: string): void {
  expandedArtifactLists.delete(rowKey);
  expandedArtifactLists.add(rowKey);
  while (expandedArtifactLists.size > EXPANDED_ARTIFACT_LIST_LIMIT) {
    const oldest = expandedArtifactLists.values().next().value;
    if (oldest === undefined) break;
    expandedArtifactLists.delete(oldest);
  }
}

/** Keep `anchor` at the same viewport position while `change` resizes content above it. */
function keepAnchorInPlace(anchor: HTMLElement, change: () => void): void {
  const before = anchor.getBoundingClientRect().top;
  change();
  const delta = anchor.getBoundingClientRect().top - before;
  if (delta === 0) return;
  let scroller: HTMLElement | null = anchor.parentElement;
  while (scroller && scroller.scrollHeight <= scroller.clientHeight) scroller = scroller.parentElement;
  if (scroller) scroller.scrollTop += delta;
}

function renderTranscriptChip(
  parent: HTMLElement,
  options: {
    text: string;
    title: string;
    className: string;
    data?: Record<string, string>;
  },
): void {
  const chip = parent.createSpan({
    cls: `molbio-molecular-workbench-activity-chip ${options.className}`,
    text: options.text,
    attr: {
      "aria-label": options.title,
      "data-full-text": options.title,
    },
  });
  for (const [key, value] of Object.entries(options.data ?? {})) {
    chip.dataset[key] = value;
  }
}

function renderTranscriptArtifacts(
  parent: HTMLElement,
  transcript: WorkbenchOperationTranscriptRow,
  options: MolecularWorkbenchActivityRailOptions,
  rowKey: string,
): void {
  const artifacts = parent.createDiv({ cls: "molbio-molecular-workbench-activity-artifacts" });
  artifacts.id = `molbio-workbench-activity-artifacts-${++artifactListIdCounter}`;
  const overflow = transcript.artifactOverflow;
  const expanded = overflow > 0 && expandedArtifactLists.has(rowKey);
  const shown = expanded ? transcript.artifacts : transcript.visibleArtifacts;
  shown.forEach((artifact, index) => {
    renderTranscriptArtifactButton(artifacts, artifact, options, rowKey, index >= transcript.visibleArtifacts.length);
  });
  if (overflow === 0) return;

  // "+N more" is a real button. It opens the rest of the list in
  // place and moves focus to the first artifact it revealed; "Show fewer"
  // closes the list and keeps itself under the pointer.
  const toggle = artifacts.createEl("button", {
    cls: "molbio-molecular-workbench-activity-artifact-more",
    attr: { type: "button", "aria-controls": artifacts.id },
  });
  trackArtifactFocus(toggle, rowKey, "more");
  const setOpen = (open: boolean): void => {
    toggle.setText(open ? "Show fewer" : `+${overflow} more`);
    toggle.setAttribute("aria-expanded", String(open));
    toggle.setAttribute("aria-label", open
      ? "Show fewer artifacts"
      : `Show ${overflow} more artifact${overflow === 1 ? "" : "s"}`);
  };
  setOpen(expanded);
  toggle.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    if (toggle.getAttribute("aria-expanded") === "true") {
      expandedArtifactLists.delete(rowKey);
      keepAnchorInPlace(toggle, () => {
        artifacts.querySelectorAll("[data-artifact-overflow]").forEach((button) => button.remove());
        setOpen(false);
      });
      return;
    }
    rememberExpandedArtifactList(rowKey);
    const revealed = transcript.artifacts.slice(transcript.visibleArtifacts.length).map((artifact) => {
      const button = renderTranscriptArtifactButton(artifacts, artifact, options, rowKey, true);
      artifacts.insertBefore(button, toggle);
      return button;
    });
    setOpen(true);
    revealed[0]?.focus({ preventScroll: true });
  });
  toggle.addEventListener("keydown", (event) => event.stopPropagation());
}

function renderTranscriptArtifactButton(
  parent: HTMLElement,
  artifact: WorkbenchTranscriptArtifact,
  options: MolecularWorkbenchActivityRailOptions,
  rowKey: string,
  overflow: boolean,
): HTMLButtonElement {
  const button = parent.createEl("button", {
    cls: `molbio-molecular-workbench-activity-artifact molbio-molecular-workbench-activity-artifact--${artifact.kind}`,
    attr: {
      type: "button",
      "aria-label": `Open ${artifact.label.toLowerCase()} ${artifact.path}`,
    },
  });
  button.dataset.artifactKind = artifact.kind;
  button.dataset.artifactPath = artifact.path;
  button.dataset.reviewable = artifact.reviewable ? "true" : "false";
  if (artifact.role) button.dataset.artifactRole = artifact.role;
  if (overflow) button.dataset.artifactOverflow = "true";
  trackArtifactFocus(button, rowKey, `artifact:${artifact.path}`);
  setIcon(button.createSpan({ cls: "molbio-molecular-workbench-activity-artifact-icon" }), artifactIcon(artifact));
  button.createSpan({
    cls: "molbio-molecular-workbench-activity-artifact-label",
    text: `${artifact.label} ${artifact.shortPath}`,
  });
  button.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    void openActivityArtifact(options, artifact);
  });
  button.addEventListener("keydown", (event) => event.stopPropagation());
  return button;
}

function renderTranscriptActions(
  parent: HTMLElement,
  transcript: WorkbenchOperationTranscriptRow,
  options: MolecularWorkbenchActivityRailOptions,
  includeOpenActions = true,
): void {
  const actions = parent.createDiv({ cls: "molbio-molecular-workbench-activity-actions" });
  const firstArtifact = transcript.artifacts[0];
  if (includeOpenActions && firstArtifact) {
    renderTranscriptActionButton(actions, {
      icon: "external-link",
      label: `Open ${firstArtifact.label.toLowerCase()}`,
      onClick: () => void openActivityArtifact(options, firstArtifact),
    });
  }
  renderTranscriptActionButton(actions, {
    icon: "copy",
    label: "Copy artifact paths",
    onClick: () => copyTranscriptText(transcript.copyText, "operation artifacts"),
  });
  if (includeOpenActions && transcript.reviewArtifact) {
    const reviewArtifact = transcript.reviewArtifact;
    renderTranscriptActionButton(actions, {
      icon: "search-check",
      label: `Review ${reviewArtifact.label.toLowerCase()}`,
      onClick: () => void openActivityArtifact(options, reviewArtifact),
    });
  }
}

function renderTranscriptActionButton(
  parent: HTMLElement,
  options: {
    icon: string;
    label: string;
    onClick: () => void;
  },
): void {
  const button = parent.createEl("button", {
    cls: "molbio-molecular-workbench-activity-action-btn",
    attr: {
      type: "button",
      "aria-label": options.label,
    },
  });
  setIcon(button.createSpan(), options.icon);
  button.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    options.onClick();
  });
  button.addEventListener("keydown", (event) => event.stopPropagation());
}

async function openActivityArtifact(
  options: MolecularWorkbenchActivityRailOptions,
  artifact: WorkbenchTranscriptArtifact,
): Promise<void> {
  try {
    const target = options.app.vault.getAbstractFileByPath(artifact.path);
    if (target instanceof TFile) {
      await revealWorkbenchFile(options.app, target);
      return;
    }
    await options.app.workspace.openLinkText(artifact.path, options.file?.path ?? "", false);
  } catch (err) {
    notify.error(`Open ${artifact.label.toLowerCase()}`, err);
  }
}

function copyTranscriptText(text: string, label: string): void {
  const clipboard = typeof navigator !== "undefined" ? navigator.clipboard : null;
  if (!clipboard?.writeText) {
    notify.copyFailed("no-api");
    return;
  }
  clipboard.writeText(text)
    .then(() => notify.copied(label))
    .catch(() => notify.copyFailed("manual"));
}

function artifactIcon(artifact: WorkbenchTranscriptArtifact): string {
  if (artifact.kind === "report") return "clipboard-list";
  if (artifact.kind === "provenance") return "history";
  if (artifact.kind === "review") return "search-check";
  if (artifact.kind === "output") return "file-text";
  return "paperclip";
}

function outcomeTitle(outcome: WorkbenchTranscriptOutcome): string {
  return [
    outcome.resultStatus ? `Result status: ${outcome.resultStatus}` : null,
    outcome.validationStatus ? `Validation status: ${outcome.validationStatus}` : null,
    outcome.detail,
  ].filter((part): part is string => !!part).join("\n") || outcome.label;
}

function outcomeChipText(outcome: WorkbenchTranscriptOutcome): string {
  if (outcome.resultStatus) return `Result ${outcome.resultStatus}`;
  if (outcome.validationStatus) return `Validation ${outcome.validationStatus}`;
  return outcome.label;
}

/** The workbench names a comment "Comment", the same noun as its panel and
 *  its Add comment button. */
function rowActionLabel(action: string): string {
  return action === "comment" ? "Comment" : actionLabel(action);
}

/** An agent's sequence edit in words, from the request and bases it recorded. */
function agentSequenceEditDetail(entry: ActivityEntry): string {
  try {
    const sentence = sequenceEditSentence(JSON.parse(entry.metadata?.resultDetail ?? ""));
    // Numbering notices follow the recorded summary after " · ".
    if (sentence) return [sentence, ...entry.detail.split(" · ").slice(1)].join(" · ");
  } catch { /* An older or hand-edited record keeps its own summary. */ }
  return entry.detail;
}

function activityAriaLabel(
  entry: ActivityEntry,
  now: number,
  transcript: WorkbenchOperationTranscriptRow,
  detail: string,
): string {
  const pieces = [
    rowActionLabel(entry.action),
    detail,
    transcript.origin.label,
    transcript.outcome.label,
    transcript.outcome.resultStatus ? `result ${transcript.outcome.resultStatus}` : null,
    transcript.outcome.validationStatus ? `validation ${transcript.outcome.validationStatus}` : null,
    relativeTime(entry.time, now),
    transcript.artifacts.length > 0 ? `${transcript.artifacts.length} artifacts` : null,
  ].filter((piece): piece is string => !!piece);
  return pieces.join(", ");
}
