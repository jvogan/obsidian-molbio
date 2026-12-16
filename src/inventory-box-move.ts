/** Local, revision-checked box moves. The journal survives note/history write failures. */
import { notify } from "./util/notify";
import { assertTeamInventoryWriteAllowed, teamInventoryAccessMode, TeamInventoryAccessError } from "./team-inventory-access";
import { App, TFile, TFolder } from "obsidian";
import { withVaultPathLocks, vaultPathLockKey } from "./vault-write-lock";
import { computeVaultRevision } from "./vault-revision";
import {
  INVENTORY_JOURNAL_FOLDER, INVENTORY_TRANSACTIONS_FOLDER, isSafeInventoryNotePath,
  mutateInventoryItemMarkdown, parseInventoryItemMarkdown, parseInventoryFrontmatterMarkdown, normalizeInventoryIdentity,
  type InventoryItem, type InventoryLocation,
} from "./notebook-inventory";
import { createInventoryOperationId, inventoryOperationJournalPath, settleInventoryOperationActivity, withInventoryOperationSourceLock } from "./inventory-operation-journal";
import { prepareInventoryStockOwnership, assertInventoryStockClaimsAvailable, inventoryStockWriteKeys, invalidateInventoryStockIndex, InventoryStockIndex, refreshInventoryStockIndex, inventoryStockHoldsTube, describeSkippedStockNotes } from "./inventory-stock-constraints";
import { buildInventoryFormHistory } from "./view/inventory-ui-helpers";

type Box = Pick<InventoryLocation, "freezer" | "shelf" | "box">;
type History = { path: string; source: string };
interface Target {
  path: string;
  before: string;
  after: string;
  expectedRevision: string;
  afterRevision: string;
  oldLocation: InventoryLocation;
  newLocation: InventoryLocation;
  history: History[];
  undoHistory: History[];
}
export interface BoxMoveJournal {
  version: 1;
  /** Missing in old journals, whose location mutation also migrated metadata. */
  locationMutationVersion?: 2;
  operationId: string;
  from: Box;
  to: Box;
  targets: Target[];
  resolution?: "finish" | "undo";
  undoPaths?: string[];
}
export interface BoxMoveState { path: string; state: "old" | "new" | "changed" | "unreadable" }
/** The same box by the identity the barcode and well check uses: case and spacing do not make another box. */
const sameBox = (a: Box, b: Box) => ["freezer", "shelf", "box"].every((key) =>
  normalizeInventoryIdentity(a[key as keyof Box] ?? "") === normalizeInventoryIdentity(b[key as keyof Box] ?? ""));
const sameBoxSpelling = (a: Box, b: Box) => ["freezer", "shelf", "box"].every((key) =>
  (a[key as keyof Box] ?? "") === (b[key as keyof Box] ?? ""));
const refresh = () => new Error("Box contents changed. Refresh the preview. Nothing was moved.");
const journalPath = (id: string) => inventoryOperationJournalPath(id).replace(/\.journal$/, ".box-move");

async function ensureFolder(app: App, path: string): Promise<void> {
  const parts = path.split("/");
  for (let i = 1; i <= parts.length; i++) {
    const folder = parts.slice(0, i).join("/");
    const existing = app.vault.getAbstractFileByPath(folder);
    if (existing && !(existing instanceof TFolder)) throw new Error(`${folder} is not a folder.`);
    if (!existing) {
      try { await app.vault.createFolder(folder); }
      catch (error) { if (!(app.vault.getAbstractFileByPath(folder) instanceof TFolder)) throw error; }
    }
  }
}

// Share the existing inventory source locks, in a fixed order, across foreground and recovery.
async function locked<T>(app: App, paths: string[], run: () => Promise<T>, stockKeys: string[] = []): Promise<T> {
  const sorted = [...new Set(paths.map(normalizeInventoryIdentity))].sort();
  const next = (i: number): Promise<T> => i === sorted.length ? run()
    : withInventoryOperationSourceLock(sorted[i], () => next(i + 1));
  // Different source boxes still compete for the same physical destination. The stock keys of the
  // moved stocks come first, like every other stock write, so an import cannot commit into a
  // destination well while the move runs and an edit of a moving stock cannot deadlock with it.
  return withVaultPathLocks(app.vault, [vaultPathLockKey(`${INVENTORY_JOURNAL_FOLDER}/box-moves`), ...stockKeys], () => next(0));
}

export function listBoxMoveJournals(app: App): TFile[] {
  return app.vault.getFiles().filter((file) => file.path.startsWith(`${INVENTORY_JOURNAL_FOLDER}/`) && file.path.endsWith(".box-move"));
}

function isBox(value: unknown): value is Box {
  return !!value && typeof value === "object" && !Array.isArray(value)
    && Object.entries(value).every(([key, field]) => ["freezer", "shelf", "box"].includes(key) && typeof field === "string");
}

function moveHistory(before: InventoryItem, after: InventoryItem, prefix: string, timestamp: string, actor: string): History[] {
  return buildInventoryFormHistory(before, after, prefix, timestamp, actor)
    .map((entry) => ({ path: `${INVENTORY_TRANSACTIONS_FOLDER}/${entry.transaction.id}.md`, source: entry.markdown }));
}

export function parseBoxMoveJournal(source: string, path: string): BoxMoveJournal {
  const record = JSON.parse(source) as BoxMoveJournal;
  if (record.version !== 1 || (record.locationMutationVersion !== undefined && record.locationMutationVersion !== 2) || journalPath(record.operationId) !== path || !isBox(record.from) || !isBox(record.to) || sameBoxSpelling(record.from, record.to)
    || !Array.isArray(record.targets) || !record.targets.length
    || (record.resolution !== undefined && record.resolution !== "finish" && record.resolution !== "undo")) {
    throw new Error(`${path}: invalid box move journal.`);
  }
  const paths = new Set<string>();
  for (const [index, target] of record.targets.entries()) {
    if (!isSafeInventoryNotePath(target.path) || paths.has(target.path)
      || computeVaultRevision(target.before) !== target.expectedRevision || computeVaultRevision(target.after) !== target.afterRevision) {
      throw new Error(`${path}: invalid item revision.`);
    }
    paths.add(target.path);
    const before = parseInventoryItemMarkdown(target.before, target.path);
    const after = parseInventoryItemMarkdown(target.after, target.path);
    if (before.id !== after.id || !sameBox(before.location, record.from) || !sameBox(after.location, record.to)
      || before.location.well !== after.location.well
      || JSON.stringify(before.location) !== JSON.stringify(target.oldLocation)
      || JSON.stringify(after.location) !== JSON.stringify(target.newLocation)) throw new Error(`${path}: invalid item location.`);
    // Hashes establish consistency, not authorization. Rebuild the only
    // permitted edit from the original note and the recorded destination.
    // updatedAt is the mutation clock already stored in the resulting note;
    // replaying with it preserves journals created before recovery validation.
    if (typeof after.updatedAt !== "number" || !Number.isFinite(after.updatedAt)
      || mutateInventoryItemMarkdown(target.before, before, { location: { ...before.location, ...record.to } },
        { expectedRevision: target.expectedRevision, now: after.updatedAt, legacyLocationMetadataMigration: record.locationMutationVersion === undefined }).markdown !== target.after) {
      throw new Error(`${path}: invalid location-only change for ${target.path}; refusing box move recovery.`);
    }
    for (const history of [target.history, target.undoHistory]) {
      if (!Array.isArray(history) || history.length !== 1 || typeof history[0].source !== "string"
        || !isSafeInventoryNotePath(history[0].path) || !history[0].path.startsWith(`${INVENTORY_TRANSACTIONS_FOLDER}/${record.operationId}-`)
        || paths.has(history[0].path)) throw new Error(`${path}: invalid move history.`);
      paths.add(history[0].path);
    }
    // Existing journals store the operation's provenance in their history.
    // Accept that metadata only; derive every other history byte (including
    // its exact path, item identity, and both location transitions) ourselves.
    const metadata = parseInventoryFrontmatterMarkdown(target.history[0].source, target.history[0].path);
    if (typeof metadata.timestamp !== "string" || !Number.isFinite(Date.parse(metadata.timestamp))
      || typeof metadata.actor !== "string" || !metadata.actor) throw new Error(`${path}: invalid move history.`);
    const legacyHistory = !Object.hasOwn(metadata, "transaction-summary");
    for (const [actual, expected] of [
      [target.history, moveHistory(before, after, `${record.operationId}-${index}-move`, metadata.timestamp, metadata.actor)],
      [target.undoHistory, moveHistory(after, before, `${record.operationId}-${index}-undo`, metadata.timestamp, metadata.actor)],
    ]) {
      if (expected.length !== actual.length || actual.some((entry, i) => {
        const source = legacyHistory ? expected[i].source.replace(/^transaction-summary: .*\n/m, "") : expected[i].source;
        return entry.path !== expected[i].path || entry.source !== source;
      })) {
        throw new Error(`${path}: invalid move history for ${target.path}; refusing box move recovery.`);
      }
    }
  }
  if (record.resolution === "undo" && (!Array.isArray(record.undoPaths)
    || record.undoPaths.some((path) => !record.targets.some((target) => target.path === path)))) throw new Error(`${path}: invalid undo items.`);
  return record;
}

export async function inspectBoxMove(app: App, record: BoxMoveJournal): Promise<BoxMoveState[]> {
  return Promise.all(record.targets.map(async (target): Promise<BoxMoveState> => {
    try {
      const file = app.vault.getAbstractFileByPath(target.path);
      if (!(file instanceof TFile)) return { path: target.path, state: "unreadable" };
      const revision = computeVaultRevision(await app.vault.read(file));
      return { path: target.path, state: revision === target.expectedRevision ? "old" : revision === target.afterRevision ? "new" : "changed" };
    } catch { return { path: target.path, state: "unreadable" }; }
  }));
}

async function boxStocks(app: App, index: InventoryStockIndex, boxes: readonly Box[]): Promise<InventoryItem[]> {
  const warned = new Set(index.unreadableNotes().filter(note => note.ordinary).map(note => note.path));
  await refreshInventoryStockIndex(app.vault, index);
  const ordinary = index.unreadableNotes().filter(note => note.ordinary && !warned.has(note.path));
  if (ordinary.length) notify.warn(describeSkippedStockNotes(ordinary));
  const skipped = index.unreadableNotes().filter(note => {
    if (note.ordinary) return false;
    const entry = index.get(note.path);
    const recovered = [entry?.claims, ...entry?.alternateClaims ?? []].filter(claim => !!claim);
    const claims = recovered.filter(claim => claim.unknownBox || Object.keys(claim.location).length
      || !recovered.some(candidate => Object.keys(candidate.location).length));
    // A damaged note with a known box cannot occupy a different box. Unknown container fields
    // still refuse: recovery must not guess whether the note belongs to this move.
    if (note.readFailure || !claims.length) return true;
    return claims.some(claim => claim.unknownBox || !claim.location.box || boxes.some(box =>
      (["freezer", "shelf", "box"] as const).every(key => !normalizeInventoryIdentity(claim.location[key] ?? "")
        || normalizeInventoryIdentity(claim.location[key]) === normalizeInventoryIdentity(box[key] ?? ""))));
  });
  const malformedLocation = skipped.find(note => note.locationField);
  if (malformedLocation) throw new Error(malformedLocation.reason);
  if (skipped.length) throw new Error(`Cannot move this box. ${describeSkippedStockNotes(skipped)}`);
  return [...index.values()].flatMap(({ item }) => item ? [item] : []);
}

async function validateBoxes(app: App, record: BoxMoveJournal, index: InventoryStockIndex): Promise<void> {
  const paths = new Set(record.targets.map((target) => target.path));
  for (const item of await boxStocks(app, index, [record.from, record.to])) {
    if (inventoryStockHoldsTube(item) && !paths.has(item.path) && (sameBox(item.location, record.from) || sameBox(item.location, record.to))) {
      throw new Error(`${item.path} now occupies the source or destination box. Refresh inventory.`);
    }
  }
}

async function checkHistory(app: App, histories: History[]): Promise<void> {
  for (const history of histories) {
    const file = app.vault.getAbstractFileByPath(history.path);
    if (!file) continue;
    if (!(file instanceof TFile) || computeVaultRevision(await app.vault.read(file)) !== computeVaultRevision(history.source)) {
      throw new Error(`${history.path} changed. Review its history before recovering this move.`);
    }
  }
}
class BoxMoveWriteError extends Error {}
class BoxMoveStateError extends Error {}

async function writeMoveNote<T>(path: string, run: () => Promise<T>): Promise<T> {
  try { return await run(); }
  catch (error) {
    if (error instanceof BoxMoveStateError) throw error;
    console.error(`[molbio] box move could not write ${path}`, error);
    throw new BoxMoveWriteError(`Could not update ${path}. Check that the note is writable.`);
  }
}

async function writeHistory(app: App, histories: History[]): Promise<void> {
  for (const history of histories) {
    if (!app.vault.getAbstractFileByPath(history.path)) await writeMoveNote(history.path, () => app.vault.create(history.path, history.source));
    else await checkHistory(app, [history]);
  }
}

/** Replaying either direction is idempotent, including a crash between a note and its history. */
async function apply(
  app: App, path: string, record: BoxMoveJournal, source: string, direction: "finish" | "undo",
  stockIndex: InventoryStockIndex, reviewedFile: TFile,
): Promise<void> {
  const journal = reviewedFile ?? app.vault.getAbstractFileByPath(path);
  if (!(journal instanceof TFile)) throw new Error(`${path} changed. Reopen move recovery.`);
  const { size, mtime, ctime } = journal.stat ?? {};
  const sameJournal = () => journal.path === path && app.vault.getAbstractFileByPath(path) === journal
    && journal.stat?.size === size && journal.stat?.mtime === mtime && journal.stat?.ctime === ctime;
  const states = await inspectBoxMove(app, record);
  const conflict = states.find((state) => state.state === "changed" || state.state === "unreadable");
  if (conflict) throw new Error(`${conflict.path} ${conflict.state === "changed" ? "changed" : "cannot be read"}. Nothing else was moved.`);
  await validateBoxes(app, record, stockIndex);
  await checkHistory(app, record.targets.flatMap((target) => [...target.history, ...target.undoHistory]));
  const assertJournal = async () => {
    if (!sameJournal() || await app.vault.read(journal) !== source || !sameJournal()) {
      throw new Error(`${path} changed. Reopen move recovery.`);
    }
  };
  await prepareInventoryStockOwnership(app.vault, record.targets.map(target =>
    parseInventoryItemMarkdown(direction === "finish" ? target.after : target.before, target.path)));
  for (const target of record.targets) {
    await assertJournal();
    const file = app.vault.getAbstractFileByPath(target.path);
    if (!(file instanceof TFile)) throw new Error(`${target.path} cannot be read.`);
    const desired = direction === "finish" ? target.after : target.before;
    // No mtime/cache check: compare complete note bytes inside Vault.process().
    await writeMoveNote(target.path, () => app.vault.process(file, (current) => {
      const revision = computeVaultRevision(current);
      if (revision !== target.expectedRevision && revision !== target.afterRevision) throw new BoxMoveStateError(`${target.path} changed during the move.`);
      return desired;
    }));
    invalidateInventoryStockIndex(app.vault, target.path);
    if (direction === "finish" || record.undoPaths?.includes(target.path)) await writeHistory(app, target.history);
    if (direction === "undo" && record.undoPaths?.includes(target.path)) await writeHistory(app, target.undoHistory);
  }
  const final = await inspectBoxMove(app, record);
  if (final.some((state) => state.state !== (direction === "finish" ? "new" : "old"))) throw new Error("Box contents changed during the move. Reopen move recovery.");
  await validateBoxes(app, record, stockIndex);
  await assertJournal();
  // The final read can yield to a rename, replacement or write.
  if (await app.vault.read(journal) !== source || !sameJournal()) throw new Error(`${path} changed. Reopen move recovery.`);
  await app.vault.delete(journal);
}

/** No team box-move command exists: in a team vault both box-move entry points refuse and say what to do instead. */
export const TEAM_INVENTORY_BOX_MOVE_REFUSAL = "Moving a box is not available while this vault uses team inventory. "
  + "On the team hub, change each stock's location with Update item; the change goes to Team inventory for review.";
function assertBoxMoveAllowed(app: App): void {
  if (teamInventoryAccessMode(app.vault) !== "single") throw new TeamInventoryAccessError(TEAM_INVENTORY_BOX_MOVE_REFUSAL);
  assertTeamInventoryWriteAllowed(app.vault);
}

export async function moveInventoryBox(app: App, preview: readonly InventoryItem[], from: Box, to: Box, actor: string): Promise<void> {
  assertBoxMoveAllowed(app);
  if (sameBoxSpelling(from, to)) throw new Error("Enter a different destination for this box.");
  const destinationKeys = preview.flatMap((item) => [...inventoryStockWriteKeys(item), ...inventoryStockWriteKeys({ ...item, location: { ...item.location, ...to } })]);
  const heldKeys = new Set(destinationKeys);
  const stockIndex = new InventoryStockIndex(app.metadataCache);
  await locked(app, preview.map((item) => item.path), async () => {
    if (listBoxMoveJournals(app).length) throw new Error("Recover the unfinished box move first.");
    // Settle each stock's pending Use Activity under the source locks held here, before planning.
    for (const item of preview) {
      const file = app.vault.getAbstractFileByPath(item.path);
      if (file instanceof TFile) await settleInventoryOperationActivity(app, item.path, await app.vault.read(file));
    }
    const items = await boxStocks(app, stockIndex, [from, to]);
    const members = items.filter((item) => sameBox(item.location, from));
    if (new Set(preview.map((item) => vaultPathLockKey(item.path))).size !== preview.length) throw refresh();
    if (!preview.length || members.length !== preview.length || preview.some((item) => !members.some((current) =>
      current.path === item.path && current.id === item.id && (current.location.well ?? "") === (item.location.well ?? "")))) throw refresh();
    const occupied = items.find((item) => inventoryStockHoldsTube(item) && !preview.some((moving) => moving.path === item.path) && sameBox(item.location, to));
    if (occupied) throw new Error(`${to.box} already holds ${occupied.name}. Choose an empty box. Nothing was moved.`);
    const operationId = createInventoryOperationId("box-move");
    const timestamp = new Date().toISOString();
    const targets: Target[] = [];
    for (const item of preview) {
      const file = app.vault.getAbstractFileByPath(item.path);
      if (!(file instanceof TFile)) throw refresh();
      const before = stockIndex.get(item.path)?.source;
      if (typeof before !== "string") throw refresh();
      const current = parseInventoryItemMarkdown(before, item.path);
      if (current.id !== item.id || !sameBox(current.location, from) || (current.location.well ?? "") !== (item.location.well ?? "")) throw refresh();
      if (inventoryStockWriteKeys(current).some(key => !heldKeys.has(key))) throw refresh();
      const result = mutateInventoryItemMarkdown(before, current, { location: { ...current.location, ...to } }, { expectedRevision: computeVaultRevision(before) });

      const history = (a: InventoryItem, b: InventoryItem, suffix: string): History[] =>
        moveHistory(a, b, `${operationId}-${targets.length}-${suffix}`, timestamp, actor || "user");
      targets.push({ path: item.path, before, after: result.markdown, expectedRevision: result.beforeRevision, afterRevision: result.afterRevision,
        oldLocation: current.location, newLocation: result.item.location, history: history(current, result.item, "move"), undoHistory: history(result.item, current, "undo") });
    }
    const record: BoxMoveJournal = { version: 1, locationMutationVersion: 2, operationId, from, to, targets };
    // Recheck every source immediately before persisting intent; later races remain recoverable.
    if ((await inspectBoxMove(app, record)).some((state) => state.state !== "old")) throw refresh();
    await validateBoxes(app, record, stockIndex);
    // All final claims share the same fresh scan under the union source/destination lease.
    stockIndex.pendingFinal = new Map(targets.map(target => [target.path, parseInventoryItemMarkdown(target.after, target.path)]));
    try {
      for (const target of targets) {
        assertInventoryStockClaimsAvailable(stockIndex.pendingFinal.get(target.path)!, stockIndex, parseInventoryItemMarkdown(target.before, target.path));
      }
    } finally { stockIndex.pendingFinal = undefined; }
    await ensureFolder(app, INVENTORY_JOURNAL_FOLDER);
    await ensureFolder(app, INVENTORY_TRANSACTIONS_FOLDER);
    const path = journalPath(operationId);
    const source = JSON.stringify(record);
    const journal = await writeMoveNote(path, () => app.vault.create(path, source));
    try { await apply(app, path, record, source, "finish", stockIndex, journal); }
    catch (error) {
      console.error("[molbio] box move paused", error);
      const detail = error instanceof BoxMoveWriteError || error instanceof BoxMoveStateError ? ` ${error.message}` : "";
      throw new Error(`Box move paused.${detail} Open Move recovery to finish or undo it.`);
    }
  }, destinationKeys);
}

export async function recoverBoxMove(app: App, path: string, reviewedSource: string, direction: "finish" | "undo"): Promise<void> {
  assertBoxMoveAllowed(app);
  const record = parseBoxMoveJournal(reviewedSource, path);
  const writtenKeys = record.targets.flatMap((target) => [target.before, target.after].flatMap(source => inventoryStockWriteKeys(parseInventoryItemMarkdown(source, target.path))));
  const stockIndex = new InventoryStockIndex(app.metadataCache);
  await locked(app, record.targets.map((target) => target.path), async () => {
    const file = app.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile) || computeVaultRevision(await app.vault.read(file)) !== computeVaultRevision(reviewedSource)) throw new Error("Move journal changed. Reopen move recovery.");
    if (record.resolution && record.resolution !== direction) throw new Error("Continue the recovery already started.");
    const states = await inspectBoxMove(app, record);
    if (states.some((state) => state.state === "changed" || state.state === "unreadable")) throw new Error("An item changed or cannot be read. Reopen move recovery for details.");
    await validateBoxes(app, record, stockIndex);
    await checkHistory(app, record.targets.flatMap((target) => [...target.history, ...target.undoHistory]));
    if (!record.resolution) {
      record.resolution = direction;
      // Freeze which items actually moved, so an interrupted undo preserves exact history.
      if (direction === "undo") record.undoPaths = states.filter((state) => state.state === "new").map((state) => state.path);
      const next = JSON.stringify(record);
      await app.vault.process(file, (current) => {
        if (file.path !== path || app.vault.getAbstractFileByPath(path) !== file || current !== reviewedSource) {
          throw new Error("Move journal changed. Reopen move recovery.");
        }
        return next;
      });
      reviewedSource = next;
    }
    await apply(app, path, record, reviewedSource, direction, stockIndex, file);
  }, writtenKeys);
}
