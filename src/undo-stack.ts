import {
  restoreSequenceEditAnchors,
  sequenceEditAnchorsFingerprint,
} from "./plasmid/sequence-edit-source";
import { extractPlasmidBlockBody, replacePlasmidBlockBody } from "./plasmid/feature-yaml";
import { replayTopologyProperties, type TopologyPropertyChange } from "./plasmid/topology-properties";
import { mergePinDeltas, type PinDelta } from "./plasmid/translation-pins";

/**
 * undo-stack.ts — Per-file undo/redo stack for feature edits made through
 * the plasmid panel UI (add, edit, delete, bulk delete).
 *
 * Each entry snapshots the full text of the plasmid block body (the text
 * between the opening ```plasmid fence and the closing ``` fence). This is
 * the minimal stable unit that covers all feature edits without capturing
 * the surrounding note text.
 *
 * Scope: one independent stack per TFile.path. In-memory only — does not
 * persist across Obsidian sessions. MAX 50 undo entries per file; oldest
 * entries are evicted when the cap is reached.
 *
 * Redo invalidation: pushing a new undo entry always clears the redo stack
 * for that file, matching standard editor undo semantics.
 */

export interface UndoEntry {
  /** Human-readable label shown in the Notice, e.g. "Add feature 'GFP'". */
  description: string;
  /** Annotation-only repair leaves generated metadata untouched on Undo/Redo. */
  annotationRepair?: boolean;
  /** Slot of an in-place annotation edit in both guarded snapshots. */
  featureEditYamlIndex?: number;
  /** Indexed topology Properties follow the map only while their saved values still match. */
  topologyChange?: TopologyPropertyChange;
  /** Restore exact agent bytes when unchanged, otherwise only the guarded block. Never persist these bytes in the ledger. */
  agentEdit?: { source: string; expectedSource: string; writeId: string };
  /** Typed bases owned by this entry; merged only when its guarded snapshots join. */
  typedSequence?: { bases: string; start: number; replaced?: string; end?: number };
  carets?: number[];
  /** Full text of the plasmid block body captured BEFORE this edit. */
  snapshot: string;
  /**
   * Exact plasmid block body that must still be current before `snapshot` is
   * restored. Undo history is in-memory only, so every entry must be guarded
   * by the successful post-edit state; there is no persisted legacy format to
   * migrate.
   */
  expectedSnapshot: string;
  /**
   * Full source bytes captured for sequence edits so their owned bookmarks
   * can be restored without changing unrelated note content.
   */
  sequenceSourceSnapshot?: string;
  /** Bookmark name/position fingerprint expected before restoring the entry. */
  expectedSequenceAnchors?: string;
  /** How replaying this entry moves or restores the note's pinned translations (in-memory only). */
  pinDelta?: PinDelta;
  /** ISO timestamp of when this entry was recorded. */
  timestamp: string;
}

/** Keep the replaced bases visible when a typing run begins on a selection. */
export function describeTypedSequence(typed: NonNullable<UndoEntry["typedSequence"]>): string {
  if (typed.replaced && typed.replaced.length > 1) {
    return `replaced ${typed.start}..${typed.end ?? typed.start + typed.replaced.length - 1} (${typed.replaced}→${typed.bases}).`;
  }
  return typed.replaced
    ? `replaced ${typed.replaced} at ${typed.start} with ${typed.bases}`
    : `typed ${typed.bases} at ${typed.start}`;
}

type AssertTrue<T extends true> = T;
/** Compile-time guard: weakening expectedSnapshot back to optional must fail. */
type UndoEntryRequiresExpectedSnapshot = AssertTrue<
  UndoEntry extends { expectedSnapshot: string } ? true : false
>;

/** Raised when undo/redo would overwrite a newer edit from another surface. */
export class UndoSourceDriftError extends Error {
  constructor() {
    super("The plasmid changed after this undo entry was recorded.");
    this.name = "UndoSourceDriftError";
  }
}

export class UndoTopologyPropertiesConflictError extends Error {
  constructor() {
    super("The saved topology fields changed. The note and its undo and redo history were left unchanged.");
    this.name = "UndoTopologyPropertiesConflictError";
  }
}

/** Fail closed when a guarded undo/redo entry no longer matches live source. */
export function assertUndoEntryCurrent(entry: UndoEntry, currentSnapshot: string): void {
  if (entry.expectedSnapshot !== currentSnapshot) {
    throw new UndoSourceDriftError();
  }
}

/** Restore the note fields owned by this edit in addition to its plasmid block. */
export function restoreUndoSequenceAnchors(entry: UndoEntry, currentSource: string, targetSource: string): string {
  if (entry.topologyChange) {
    const restored = replayTopologyProperties(targetSource, entry.topologyChange);
    if (restored === null) throw new UndoTopologyPropertiesConflictError();
    return restored;
  }
  if (entry.agentEdit) {
    if (currentSource === entry.agentEdit.expectedSource) return entry.agentEdit.source;
    // A block-only restore also owns the bookmark coordinates the agent's sequence edit moved.
    if (sequenceEditAnchorsFingerprint(currentSource) !== sequenceEditAnchorsFingerprint(entry.agentEdit.expectedSource)) throw new UndoSourceDriftError();
    return restoreSequenceEditAnchors(targetSource, entry.agentEdit.source);
  }
  if (!entry.sequenceSourceSnapshot) return targetSource;
  if (
    entry.expectedSequenceAnchors !== undefined
    && sequenceEditAnchorsFingerprint(currentSource) !== entry.expectedSequenceAnchors
  ) {
    throw new UndoSourceDriftError();
  }
  return restoreSequenceEditAnchors(targetSource, entry.sequenceSourceSnapshot);
}

/** Reverse a successful replay without claiming unrelated bookmark state. */
export function inverseUndoEntry(
  entry: UndoEntry,
  snapshot: string,
  before: string,
  after: string,
  pinDelta?: PinDelta,
): UndoEntry {
  return {
    description: entry.description,
    carets: entry.carets?.slice().reverse(),
    annotationRepair: entry.annotationRepair,
    ...(entry.featureEditYamlIndex === undefined ? {} : { featureEditYamlIndex: entry.featureEditYamlIndex }),
    ...(entry.topologyChange ? { topologyChange: { before: entry.topologyChange.after, after: entry.topologyChange.before } } : {}),
    ...(entry.agentEdit ? { agentEdit: { source: before, expectedSource: after, writeId: entry.agentEdit.writeId } } : {}),
    snapshot,
    expectedSnapshot: entry.snapshot,
    ...(entry.sequenceSourceSnapshot !== undefined ? {
      sequenceSourceSnapshot: before,
      expectedSequenceAnchors: sequenceEditAnchorsFingerprint(after),
    } : {}),
    ...(pinDelta ? { pinDelta } : {}),
    timestamp: new Date().toISOString(),
  };
}

const pendingUndoOperations = new WeakMap<object, Promise<void>>();
const pendingBridgeSettlements = new WeakMap<object, Promise<void>>();

/** Bound commands can queue a replay before the first entry has been published. */
export function hasPendingUndoOperation(file: object): boolean {
  return pendingUndoOperations.has(file);
}

/** Serialize edits and their history publication in input order across surfaces. */
export function queueUndoableEdit(file: object, edit: () => Promise<void>): Promise<void> {
  const previous = pendingUndoOperations.get(file);
  const result = previous ? previous.then(edit, edit) : edit();
  const queued = result.finally(() => {
    if (pendingUndoOperations.get(file) === queued) pendingUndoOperations.delete(file);
  });
  pendingUndoOperations.set(file, queued);
  return queued;
}

/** History also waits for the preceding bridge request's ledger and Activity. */
export function queueUndoReplay(file: object, replay: () => Promise<void>): Promise<void> {
  const settlement = pendingBridgeSettlements.get(file);
  return queueUndoableEdit(file, settlement ? () => settlement.then(replay) : replay);
}

/** Claim a position before waiting for UI work or acquiring a vault lock.
 * Release in finally after the write and its history entry have settled. */
export function reserveUndoOrder(file: object, enqueue = queueUndoableEdit): { ready: Promise<void>; release: () => void } {
  let release!: () => void;
  const settled = new Promise<void>((resolve) => { release = resolve; });
  const ready = new Promise<void>((resolve) => {
    void enqueue(file, () => { resolve(); return settled; });
  });
  return { ready, release };
}

/** Local saves can follow a published bridge edit while provenance finishes.
 * Replays and later bridge requests must still wait for that settlement. */
export function reserveBridgeUndoOrder(file: object) {
  const position = reserveUndoOrder(file, queueUndoReplay);
  let finish!: () => void;
  const settlement = new Promise<void>((resolve) => { finish = resolve; });
  pendingBridgeSettlements.set(file, settlement);
  return {
    ready: position.ready,
    publish: position.release,
    release() {
      position.release();
      finish();
      if (pendingBridgeSettlements.get(file) === settlement) pendingBridgeSettlements.delete(file);
    },
  };
}

export class FeatureUndoStack {
  private readonly MAX = 50;
  private readonly typingRuns = new WeakMap<UndoEntry, object>();

  private readonly stacks = new Map<
    string,
    { undos: UndoEntry[]; redos: UndoEntry[] }
  >();

  /** Lazily initialise a file's stacks if not present yet. */
  private get(filePath: string): { undos: UndoEntry[]; redos: UndoEntry[] } {
    let entry = this.stacks.get(filePath);
    if (!entry) {
      entry = { undos: [], redos: [] };
      this.stacks.set(filePath, entry);
    }
    return entry;
  }

  /**
   * Push a new undo entry for the given file path.
   * Clears the redo stack (standard redo-invalidation). Evicts the oldest
   * undo entry when the MAX cap is exceeded.
   */
  push(filePath: string, entry: UndoEntry, typingRun?: object): void {
    const s = this.get(filePath);
    const previous = s.undos.at(-1);
    if (
      typingRun && previous && this.typingRuns.get(previous) === typingRun
      && previous.expectedSnapshot === entry.snapshot
      && previous.expectedSequenceAnchors !== undefined
      && entry.sequenceSourceSnapshot !== undefined
      && previous.expectedSequenceAnchors === sequenceEditAnchorsFingerprint(entry.sequenceSourceSnapshot)
    ) {
      // Retain the first exact bytes; guard undo against the latest committed bytes.
      previous.expectedSnapshot = entry.expectedSnapshot;
      previous.expectedSequenceAnchors = entry.expectedSequenceAnchors;
      const pinDelta = mergePinDeltas(entry.pinDelta, previous.pinDelta);
      if (pinDelta) previous.pinDelta = pinDelta;
      if (previous.carets && entry.carets) previous.carets[1] = entry.carets[1];
      if (previous.typedSequence && entry.typedSequence) {
        previous.typedSequence.bases += entry.typedSequence.bases;
        previous.description = describeTypedSequence(previous.typedSequence);
      }
      previous.timestamp = entry.timestamp;
    } else {
      s.undos.push(entry);
      if (typingRun) this.typingRuns.set(entry, typingRun);
    }
    if (s.undos.length > this.MAX) {
      s.undos.shift(); // evict oldest
    }
    s.redos = []; // new action invalidates redo history
  }

  /**
   * Pop the most-recent undo entry for the given file.
   * Returns undefined if the stack is empty.
   */
  popUndo(filePath: string): UndoEntry | undefined {
    return this.get(filePath).undos.pop();
  }

  /** The most-recent undo entry for the given file, left on the stack. */
  peekUndo(filePath: string): UndoEntry | undefined {
    return this.stacks.get(filePath)?.undos.at(-1);
  }

  /**
   * Pop the most-recent redo entry for the given file.
   * Returns undefined if the redo stack is empty.
   */
  popRedo(filePath: string): UndoEntry | undefined {
    return this.get(filePath).redos.pop();
  }

  /** The most-recent redo entry for the given file, left on the stack. */
  peekRedo(filePath: string): UndoEntry | undefined {
    return this.stacks.get(filePath)?.redos.at(-1);
  }

  /**
   * Push to the undo stack WITHOUT clearing the redo stack.
   * Used by the redo handler to record the pre-redo snapshot as an undo
   * entry while preserving remaining redo entries.
   */
  pushUndoOnly(filePath: string, entry: UndoEntry): void {
    const s = this.get(filePath);
    s.undos.push(entry);
    if (s.undos.length > this.MAX) s.undos.shift();
  }

  /**
   * Push a redo entry. Called by handleUndo after applying the undo so
   * the user can redo the operation they just undid.
   */
  pushRedo(filePath: string, entry: UndoEntry): void {
    const s = this.get(filePath);
    s.redos.push(entry);
    if (s.redos.length > this.MAX) {
      s.redos.shift();
    }
  }

  /** Discard both stacks for the given file (e.g. on file close). */
  clear(filePath: string): void {
    this.stacks.delete(filePath);
  }

  /** Move a file's in-memory history after an Obsidian vault rename. */
  moveFile(oldPath: string, newPath: string): void {
    if (oldPath === newPath) return;
    const history = this.stacks.get(oldPath);
    if (!history) return;
    this.stacks.delete(oldPath);
    this.stacks.set(newPath, history);
  }

  /** Keep a committed note rename in every reachable Undo/Redo snapshot. */
  rebaseNoteIdentity(filePath: string, before: string, after: string, rewrite: (source: string) => string): void {
    const history = this.stacks.get(filePath);
    if (!history || before === after) return;

    let beforeBlock: string;
    let afterBlock: string;
    try {
      beforeBlock = extractPlasmidBlockBody(before);
      afterBlock = extractPlasmidBlockBody(after);
    } catch { return; }

    for (const entries of [history.undos, history.redos]) {
      let expected = beforeBlock;
      let renamedExpected = afterBlock;
      for (let i = entries.length - 1; i >= 0; i--) {
        const entry = entries[i];
        if (entry.expectedSnapshot !== expected) {
          // A rename can make a stale expectation match by rewriting the name.
          if (entry.expectedSnapshot === renamedExpected) entries.splice(0, i + 1);
          break;
        }
        try {
          const renamedSnapshot = extractPlasmidBlockBody(rewrite(replacePlasmidBlockBody(before, entry.snapshot)));
          if (entry.agentEdit) {
            entry.agentEdit = {
              source: rewrite(entry.agentEdit.source),
              expectedSource: rewrite(entry.agentEdit.expectedSource),
              writeId: entry.agentEdit.writeId,
            };
          }
          expected = entry.snapshot;
          entry.snapshot = renamedSnapshot;
          entry.expectedSnapshot = renamedExpected;
          renamedExpected = renamedSnapshot;
        } catch { break; }
      }
    }
  }

  canUndo(filePath: string): boolean {
    return (this.stacks.get(filePath)?.undos.length ?? 0) > 0;
  }

  canRedo(filePath: string): boolean {
    return (this.stacks.get(filePath)?.redos.length ?? 0) > 0;
  }

  /** For tests — returns the current size of the undo stack for a file. */
  undoSize(filePath: string): number {
    return this.stacks.get(filePath)?.undos.length ?? 0;
  }

  /** For tests — returns the current size of the redo stack for a file. */
  redoSize(filePath: string): number {
    return this.stacks.get(filePath)?.redos.length ?? 0;
  }
}

/** Apply an Obsidian rename event to every in-memory undo surface. */
export function moveUndoHistories(
  oldPath: string,
  newPath: string,
  stacks: readonly FeatureUndoStack[],
): void {
  for (const stack of stacks) stack.moveFile(oldPath, newPath);
}

/** Apply an Obsidian delete event to every in-memory undo surface. */
export function clearUndoHistories(
  filePath: string,
  stacks: readonly FeatureUndoStack[],
): void {
  for (const stack of stacks) stack.clear(filePath);
}
