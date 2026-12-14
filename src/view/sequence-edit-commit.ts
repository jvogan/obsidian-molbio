/**
 * Race-safe sequence-edit persistence shared by sequence surfaces.
 *
 * Coordinates are derived from the note bytes that were rendered.  The
 * compare-and-swap check therefore belongs inside `vault.process`, immediately
 * before parsing and applying the edit; a stale view can never replace a newer
 * note with a precomputed blob.
 */

import type { App, TFile } from "obsidian";
import { parsePlasmidBlock } from "../plasmid/parse";
import { extractPlasmidBlockBody } from "../plasmid/feature-yaml";
import {
  previewSequenceEdit,
  type SequenceEditPreview,
  type SequenceEditRequest,
} from "../plasmid/sequence-edit";
import { applySequenceEditToSource } from "../plasmid/sequence-edit-source";
import { computeVaultRevision, type VaultRevision } from "../vault-revision";
import { makeEpisodeId, processNoteTextWithActivity } from "./activity-log";
import { assertWorkbenchSequenceEditRevision } from "./workbench-sequence-edit-guard";
import type { UndoEntry } from "../undo-stack";

/**
 * Contiguous bases typed, or deleted with Backspace or Delete, in one note
 * within a minute read as one Activity record ("Typed ACGTAC at 100"),
 * updated in place while the note is still exactly as the last key left it.
 * A key joins only when it changes the same features with the same notices,
 * so the record's counts and notices stay exact. Undo keeps its own steps.
 */
const TYPING_RECORD_WINDOW_MS = 60_000;
interface TypingRecord {
  id: string;
  /** First base of the run, in the coordinates before the run began. */
  start: number;
  bases: string;
  deleted: number;
  at: number;
  effects: string;
  revision?: VaultRevision;
}
// Keyed by note path; the exact revision check keeps vaults and notes apart.
const typingRecords = new Map<string, TypingRecord>();

export interface SequenceEditCommitResult {
  preview: SequenceEditPreview;
  beforeSource: string;
  afterSource: string;
  beforeBlock: string;
  afterBlock: string;
  revisionBefore: VaultRevision;
  revisionAfter: VaultRevision;
}

/** Conservatively detect whether undo/redo changed biological sequence. */
export function plasmidBlockSequenceChanged(beforeBlock: string, afterBlock: string): boolean {
  try {
    const before = parsePlasmidBlock(beforeBlock);
    const after = parsePlasmidBlock(afterBlock);
    if (!before.ok || !after.ok) return true;
    return before.plasmid.length !== after.plasmid.length
      || before.plasmid.sequence !== after.plasmid.sequence;
  } catch {
    return true;
  }
}

export function replayCaret(entry: UndoEntry) {
  const a = parsePlasmidBlock(entry.expectedSnapshot), b = parsePlasmidBlock(entry.snapshot);
  if (!a.ok || !b.ok) return null;
  const from = a.plasmid.sequence ?? "", to = b.plasmid.sequence ?? "";
  if (from === to) return null;
  if (entry.carets) return entry.carets[0];
  let end = to.length, old = from.length;
  while (end && old && to[end - 1] === from[old - 1]) { end--; old--; }
  return end + 1;
}

/**
 * Apply one sequence edit against the exact note revision used to render it.
 *
 * The callback parses and mutates the live atomically replaced source so all
 * unknown frontmatter, prose, links, and formatting remain intact. An existing
 * matching frontmatter length follows the sequence through the shared writer.
 * A revision conflict throws before the callback returns a
 * replacement source, so the vault remains unchanged.
 */
export async function commitSequenceEditWithRevision(
  app: App,
  file: TFile,
  expectedRevision: VaultRevision,
  request: SequenceEditRequest,
): Promise<SequenceEditCommitResult | null> {
  let typing: TypingRecord | undefined;
  const committed = await processNoteTextWithActivity(
    app,
    file,
    (source) => {
      assertWorkbenchSequenceEditRevision(file.path, expectedRevision, source);
      const block = extractPlasmidBlockBody(source);
      const parsed = parsePlasmidBlock(block);
      if (!parsed.ok) {
        throw new Error(parsed.errors.map((error) => error.message).join("; "));
      }
      const nextPreview = previewSequenceEdit(parsed.plasmid, request);
      const nextSource = applySequenceEditToSource(source, nextPreview);
      const afterBlock = extractPlasmidBlockBody(nextSource);
      if (block === afterBlock) return null;
      return {
        source: nextSource,
        value: { preview: nextPreview, beforeSource: source, afterSource: nextSource, beforeBlock: block, afterBlock },
      };
    },
    ({ preview }) => {
      const open = typingRecords.get(file.path);
      typing = typedRecord(preview, open?.revision === expectedRevision ? open : undefined);
      return {
        action: "edit",
        detail: sequenceEditActivityDetail(preview, typing),
        by: "user",
        id: typing?.id,
      };
    },
    { skipUnchanged: true },
  );

  if (!committed) return null;
  // Assigned inside the atomic write; the cast undoes TypeScript's narrowing.
  const written = typing as TypingRecord | undefined;
  const revisionAfter = computeVaultRevision(committed.source);
  if (written) typingRecords.set(file.path, { ...written, revision: revisionAfter });
  else typingRecords.delete(file.path);

  return {
    preview: committed.value.preview,
    beforeSource: committed.value.beforeSource,
    afterSource: committed.value.afterSource,
    beforeBlock: committed.value.beforeBlock,
    afterBlock: committed.value.afterBlock,
    revisionBefore: expectedRevision,
    revisionAfter,
  };
}

/** This keystroke's bases, joined to the open record when they continue it. */
function typedRecord(preview: SequenceEditPreview, open: TypingRecord | undefined): TypingRecord | undefined {
  const { request } = preview;
  const typed = request.intent === "insert-before" || request.intent === "insert-after" ? request.replacement ?? "" : "";
  if (!request.cursorEdit || !(typed || (request.intent === "delete" && request.absStart === request.absEnd))) return undefined;
  const start = request.intent === "insert-after" ? request.absEnd + 1 : request.absStart;
  const at = Date.now();
  const effects = JSON.stringify([preview.featureChanges.map((change) => change.changed && [change.originalIndex, !change.nextFeature]),
    preview.notices, preview.multipartChanges?.notices]);
  // Backspace deletes the base before the run; Delete removes the base where it starts.
  return open && open.effects === effects && at - open.at <= TYPING_RECORD_WINDOW_MS
    && (typed ? !open.deleted && start === open.start + open.bases.length : !open.bases && (start === open.start || start === open.start - 1))
    ? { ...open, start: Math.min(open.start, start), bases: open.bases + typed, deleted: open.deleted + (typed ? 0 : 1), at }
    : { id: makeEpisodeId("", "user", "edit", typed), start, bases: typed, deleted: typed ? 0 : 1, at, effects };
}

function sequenceEditActivityDetail(preview: SequenceEditPreview, typing?: TypingRecord): string {
  const { request } = preview;
  const span = `${request.absStart}..${request.absEnd}`;
  const insertSpan = request.absStart === request.absEnd ? `${request.absStart}` : span;
  const operation = typing?.bases
    ? `Typed ${typing.bases} at ${typing.start}`
    : typing
    ? `Delete sequence ${typing.start}..${typing.start + typing.deleted - 1}`
    : request.intent === "reverse-complement-range"
    ? `Reverse-complement sequence ${span}`
    : request.intent === "replace"
      ? `Replace sequence ${span}`
    : request.intent === "insert-before"
      ? `Insert sequence before ${insertSpan}`
      : request.intent === "insert-after"
        ? `Insert sequence after ${insertSpan}`
        : `Delete sequence ${span}`;
  const length = typing ? typing.bases.length - typing.deleted : preview.delta;
  const delta = length === 0
    ? "no length change"
    : `${length > 0 ? "+" : ""}${length} bp`;
  const updatedCount = preview.featureChanges.filter((change) => change.changed && change.nextFeature !== null).length;
  const removedCount = preview.featureChanges.filter((change) => change.changed && change.nextFeature === null).length;
  const featureSummary = [
    updatedCount > 0
      ? `${updatedCount} feature${updatedCount === 1 ? "" : "s"} updated`
      : null,
    removedCount > 0
      ? `${removedCount} feature${removedCount === 1 ? "" : "s"} removed`
      : null,
  ].filter((value): value is string => value !== null).join(", ");
  const notices = [...(preview.notices ?? []), ...(preview.multipartChanges?.notices ?? [])].join(" ");
  return `${operation} (${delta}${featureSummary ? `; ${featureSummary}` : ""})${notices ? ` · ${notices}` : ""}`;
}
