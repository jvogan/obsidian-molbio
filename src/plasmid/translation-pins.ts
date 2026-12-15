import type { Feature, Plasmid } from "./types";
import type { SequenceEditPreview } from "./sequence-edit";
import { displayFrameLabel } from "./translation-labels";

/** Where a plugin's saved data keeps the pins, one record per note path. */
export const TRANSLATION_PINS_KEY = "translationPins";
/** Most pinned translations kept for one file. */
export const MAX_PINS_PER_FILE = 32;
/** Most files whose pins are kept; the least recently changed are dropped first. */
export const MAX_PINNED_FILES = 256;

export type StoredTranslationPinStrand = "+" | "-";
export type StoredTranslationPinFrame = 1 | 2 | 3;

/** Compact persisted translation pin record (no amino-acid or DNA strings). */
export interface StoredTranslationPin {
  source: "cds" | "plain";
  start: number;
  end: number;
  strand: StoredTranslationPinStrand;
  frame: StoredTranslationPinFrame;
  featureId?: string;
  dnaHash?: string;
  /** Genetic code and initiator handling of a CDS pinned as the plain range it covers. */
  table?: 1 | 2 | 4 | 11;
  initiator?: boolean;
}

/** Compact file-scoped pin set validated against length and topology on restore. */
export interface StoredFileTranslationPins {
  length: number;
  topology: Plasmid["topology"];
  pins: StoredTranslationPin[];
}

export interface WorkbenchFileTranslationPins extends StoredFileTranslationPins {
  filePath: string;
}

/** One edit in 0-based coordinates of the sequence before it: `del` bases at `pos` become `ins` bases. */
export interface PinEdit {
  pos: number;
  del: number;
  ins: number;
}

/** Remap the pin set through `edit`, then put `add` back. */
export interface PinStep extends PinEdit {
  add?: StoredTranslationPin[];
}

/** The pin change one history replay makes; `length` and `topology` describe the sequence it leaves. */
export interface PinDelta {
  steps: PinStep[];
  length: number;
  topology: Plasmid["topology"];
}

export interface PinnedTranslationLike {
  source: "cds" | "plain";
  absStart: number;
  absEnd: number;
  direction: "forward" | "reverse";
  frameLabel: string;
  dna?: string;
  dnaHash?: string;
  featureId?: string;
  table?: 1 | 2 | 4 | 11;
  initiator?: boolean;
}

/** One change a pane makes to a note's pins: a pin added or removed, or all of them cleared. */
export interface PinChange {
  add?: StoredTranslationPin;
  remove?: StoredTranslationPin;
  clear?: boolean;
}

const posInt = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 1;

/** Case-insensitive 32-bit FNV-1a hex checksum of a DNA slice. */
export function hashPinnedDna(dna: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < dna.length; i++) {
    let c = dna.charCodeAt(i);
    if (c >= 97 && c <= 122) c -= 32;
    h = Math.imul(h ^ c, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

export function normalizeStoredFilePins(raw: unknown): StoredFileTranslationPins | null {
  if (!raw || typeof raw !== "object") return null;
  const { length, topology, pins: list } = raw as Record<string, unknown>;
  if (!posInt(length) || length < 3 || (topology !== "circular" && topology !== "linear") || !Array.isArray(list)) {
    return null;
  }
  const pins: StoredTranslationPin[] = [];
  for (const item of list) {
    if (pins.length >= MAX_PINS_PER_FILE) break;
    if (!item || typeof item !== "object") continue;
    const { source, start, end, strand, frame, featureId, dnaHash, table, initiator } = item as Record<string, unknown>;
    if (
      (source !== "cds" && source !== "plain")
      || (strand !== "+" && strand !== "-")
      || (frame !== 1 && frame !== 2 && frame !== 3)
      || !posInt(start) || !posInt(end) || start > length || end > length
      || (start > end && topology !== "circular")
    ) continue;
    const id = typeof featureId === "string" ? featureId.trim() : "";
    // A CDS is tied to its feature by id; one without an id is a plain range.
    const pin: StoredTranslationPin = { source: source === "cds" && id ? "cds" : "plain", start, end, strand, frame };
    if (pin.source === "cds") pin.featureId = id;
    else if (table === 1 || table === 2 || table === 4 || table === 11) {
      pin.table = table;
      if (initiator === true) pin.initiator = true;
    }
    if (typeof dnaHash === "string" && dnaHash.length === 8) pin.dnaHash = dnaHash.toLowerCase();
    pins.push(pin);
  }
  return pins.length ? { length, topology, pins } : null;
}

export function toStoredFilePins(
  { length, topology }: Pick<Plasmid, "length" | "topology">,
  list: readonly PinnedTranslationLike[],
): StoredFileTranslationPins | null {
  if (!posInt(length) || length < 3 || !list.length) return null;
  return {
    length,
    topology,
    pins: list.slice(0, MAX_PINS_PER_FILE).map((p) => {
      const f = Number(p.frameLabel.slice(1));
      if (!p.dnaHash && p.dna) p.dnaHash = hashPinnedDna(p.dna);
      return {
        source: p.source,
        start: p.absStart,
        end: p.absEnd,
        strand: p.direction === "reverse" ? "-" : "+",
        frame: f === 2 || f === 3 ? f : 1,
        ...(p.source === "cds" && p.featureId ? { featureId: p.featureId } : {}),
        ...(p.source === "plain" && p.table ? { table: p.table, ...(p.initiator ? { initiator: true } : {}) } : {}),
        ...(p.dnaHash ? { dnaHash: p.dnaHash } : {}),
      };
    }),
  };
}

/** What names a pin: where it is and how it reads, not the checksum of its bases. */
const pinKey = (p: StoredTranslationPin): string =>
  `${p.source}${p.start}.${p.end}${p.strand}${p.frame}${p.featureId ?? ""}${p.table ?? ""}${p.initiator ? "i" : ""}`;
const pinSig = (p: StoredTranslationPin): string => pinKey(p) + (p.dnaHash ?? "");
export const sameTranslationPin = (a: StoredTranslationPin, b: StoredTranslationPin): boolean => pinSig(a) === pinSig(b);
/** Whether a stored pin still reads the bases it was made on. */
const pinFits = ({ sequence: seq, features }: PinShape, pin: StoredTranslationPin): boolean =>
  (!pin.dnaHash || !seq
    || hashPinnedDna(pin.start <= pin.end ? seq.slice(pin.start - 1, pin.end) : seq.slice(pin.start - 1) + seq.slice(0, pin.end)) === pin.dnaHash)
  && (pin.source !== "cds" || !features || Boolean(matchStoredCds(features, pin)));
const samePinSet = (a: readonly StoredTranslationPin[], b: readonly StoredTranslationPin[]): boolean =>
  a.length === b.length && a.every((p, i) => sameTranslationPin(p, b[i]));

type PinListener = (filePath: string) => void;
/** The sequence a pane shows; its bases and features let a change drop pins that no longer fit. */
type PinShape = Pick<Plasmid, "length" | "topology"> & Partial<Pick<Plasmid, "sequence" | "features">>;

/**
 * The one pin set per file. A leaf reads it, writes through `set`, and hears
 * about every change to a file's pins; `rev` tells it whether the pins it
 * last drew are still current.
 */
export class TranslationPinStore {
  private files = new Map<string, StoredFileTranslationPins>();
  /** Revisions of the files that have pins. */
  private revs = new Map<string, number>();
  private listeners = new Set<PinListener>();
  private counter = 0;
  /** True once saved data has been read in this session. */
  loaded = false;
  /** Called after every change worth saving. */
  onChange: (() => void) | null = null;
  /** The save a plugin that is unloading has started; the plugin that replaces it reads saved data after it. */
  pendingSave: Promise<unknown> = Promise.resolve();

  get(filePath: string): StoredFileTranslationPins | null {
    return this.files.get(filePath) ?? null;
  }

  /** Changes whenever the file's pins (not just the sequence length) change. */
  rev(filePath: string): number {
    return this.revs.get(filePath) ?? 0;
  }

  /** Replace a file's pins; the same pins on a new length are saved quietly. */
  set(filePath: string, pins: StoredFileTranslationPins | null): void {
    const prev = this.files.get(filePath);
    const next = pins ? normalizeStoredFilePins(pins) : null;
    const same = prev && next ? samePinSet(prev.pins, next.pins) : prev === undefined && next === null;
    if (same && prev && next && prev.length === next.length && prev.topology === next.topology) return;
    if (same && !next) return;
    this.files.delete(filePath);
    if (next) this.files.set(filePath, next);
    const evicted: string[] = [];
    while (this.files.size > MAX_PINNED_FILES) {
      const oldest = this.files.keys().next().value as string;
      this.files.delete(oldest);
      this.revs.delete(oldest);
      evicted.push(oldest);
    }
    if (!same) {
      if (next) this.revs.set(filePath, ++this.counter);
      else this.revs.delete(filePath);
    }
    for (const path of same ? evicted : [filePath, ...evicted]) for (const listener of [...this.listeners]) listener(path);
    this.onChange?.();
  }

  /**
   * Apply one change a pane made while showing a sequence of `shape`. The change
   * lands on the note's current pins, so a pane that has not yet redrawn another
   * pane's change cannot undo it. A record that belongs to a different sequence
   * refuses the change (false) and is left as it is. A file at the limit first
   * drops the pins that no longer fit `shape`.
   */
  change(filePath: string, shape: PinShape, change: PinChange): boolean {
    const cur = this.files.get(filePath);
    if (cur && (cur.length !== shape.length || cur.topology !== shape.topology)) return false;
    const gone = change.remove ? pinKey(change.remove) : "";
    let pins = change.clear ? [] : (cur?.pins ?? []).filter((pin) => pinKey(pin) !== gone);
    const add = change.add;
    if (add && pins.length >= MAX_PINS_PER_FILE) pins = pins.filter((pin) => pinFits(shape, pin));
    if (add && pins.length < MAX_PINS_PER_FILE && !pins.some((pin) => pinKey(pin) === pinKey(add))) pins.push(add);
    this.set(filePath, pins.length ? { length: shape.length, topology: shape.topology, pins } : null);
    return true;
  }

  /** Whether a file's pins are exactly `list`. */
  matches(filePath: string, list: StoredFileTranslationPins | null): boolean {
    return samePinSet(this.files.get(filePath)?.pins ?? [], list?.pins ?? []);
  }

  /** Move the pins of a renamed file, or of every file under a renamed folder. */
  move(oldPath: string, newPath: string): void {
    if (oldPath === newPath) return;
    for (const key of [...this.files.keys()]) {
      if (key !== oldPath && !key.startsWith(`${oldPath}/`)) continue;
      const pins = this.files.get(key)!;
      this.set(key, null);
      this.set(newPath + key.slice(oldPath.length), pins);
    }
  }

  /** Drop the pins of a deleted file, or of every file under a deleted folder. */
  drop(path: string): void {
    for (const key of [...this.files.keys()]) if (key === path || key.startsWith(`${path}/`)) this.set(key, null);
  }

  subscribe(listener: PinListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Replace everything with saved data, without telling listeners. */
  load(raw: unknown): void {
    this.files.clear();
    this.revs.clear();
    this.loaded = true;
    for (const entry of Array.isArray(raw) ? raw.slice(-MAX_PINNED_FILES) : []) {
      const path = entry && typeof entry.filePath === "string" ? entry.filePath : "";
      const pins = path ? normalizeStoredFilePins(entry) : null;
      if (pins) this.files.set(path, pins);
    }
  }

  toJSON(): WorkbenchFileTranslationPins[] {
    return [...this.files].map(([filePath, pins]) => ({ filePath, ...pins }));
  }
}

/** Kept on the app, so a plugin reloaded in the same session finds the live pins; rename it when the store's methods change. */
const STORE_KEY = Symbol.for("molbio.translationPinStore.1");

/** The pin store shared by everything working in `app`. */
export function pinStoreFor(app: object): TranslationPinStore {
  const host = app as { [STORE_KEY]?: TranslationPinStore };
  return host[STORE_KEY] ??= new TranslationPinStore();
}

/** Add one selection's frames together, notifying other panes once or leaving all pins untouched. */
export function addTranslationPins(
  store: TranslationPinStore,
  path: string,
  shape: PinShape,
  additions: readonly StoredTranslationPin[],
): "ok" | "stale" | "limit" {
  const current = store.get(path);
  if (current && (current.length !== shape.length || current.topology !== shape.topology)) return "stale";
  if (additions.some((pin) => !pinFits(shape, pin))) return "stale";
  let pins = [...(current?.pins ?? [])];
  for (const pin of additions) {
    const index = pins.findIndex((existing) => pinKey(existing) === pinKey(pin));
    if (index < 0) pins.push(pin);
    else if (!pinFits(shape, pins[index])) pins[index] = pin;
  }
  if (pins.length > MAX_PINS_PER_FILE) pins = pins.filter((pin) => pinFits(shape, pin));
  if (pins.length > MAX_PINS_PER_FILE) return "limit";
  store.set(path, { length: shape.length, topology: shape.topology, pins });
  return "ok";
}

/**
 * Resolve a CDS pin against current features by its id. Several features with
 * one id, or none with matching coordinates and strand, resolve to nothing.
 */
export function resolvePinnedCds(
  features: readonly Feature[],
  start: number,
  end: number,
  direction: "forward" | "reverse",
  featureId?: string,
): { feature: Feature; index: number } | null {
  let match: { feature: Feature; index: number } | null = null;
  for (let i = 0; i < features.length; i++) {
    const c = features[i];
    if (
      !featureId || c.id !== featureId || c.type.toLowerCase() !== "cds" || c.start !== start || c.end !== end
      || (c.strand === -1 ? "reverse" : "forward") !== direction
    ) continue;
    if (match) return null;
    match = { feature: c, index: i };
  }
  return match;
}

function matchStoredCds(features: readonly Feature[], pin: StoredTranslationPin, start = pin.start, end = pin.end) {
  return resolvePinnedCds(features, start, end, pin.strand === "-" ? "reverse" : "forward", pin.featureId);
}

/**
 * The edits a preview made, in the coordinates each one saw. A replace or
 * delete across the origin of a circular sequence is the tail replaced and then
 * the head dropped, which leaves the bases after the head first.
 */
export function pinEditsOfPreview({ request: r, delta, nextPlasmid }: Pick<SequenceEditPreview, "request" | "delta" | "nextPlasmid">): PinEdit[] {
  const insert = r.intent === "insert-before" || r.intent === "insert-after";
  if (insert || r.absStart <= r.absEnd) {
    const del = insert ? 0 : r.absEnd - r.absStart + 1;
    return [{ pos: r.intent === "insert-after" ? r.absEnd : r.absStart - 1, del, ins: del + delta }];
  }
  const tail = nextPlasmid.length - delta - r.absStart + 1;
  const inPlace = r.intent === "reverse-complement-range";
  return [
    { pos: r.absStart - 1, del: tail, ins: inPlace ? tail : tail + r.absEnd + delta },
    { pos: 0, del: r.absEnd, ins: inPlace ? r.absEnd : 0 },
  ];
}

/**
 * Carry the pins through `edit`: pins clear of it keep their bases (shifting
 * if it lies before them), pins it touches are removed, and a CDS pin whose
 * feature no longer matches in `features` is removed too. An edit spanning the
 * whole sequence removes every pin.
 */
export function remapStoredFilePins(
  stored: StoredFileTranslationPins | null | undefined,
  { pos, del, ins }: PinEdit,
  features?: readonly Feature[],
): { next: StoredFileTranslationPins | null; removed: StoredTranslationPin[]; moved: boolean } {
  if (!stored?.pins.length) return { next: null, removed: [], moved: false };
  const { length: oldLen, topology } = stored;
  const newLen = oldLen - del + ins;
  const kept: StoredTranslationPin[] = [];
  const removed: StoredTranslationPin[] = [];
  let shifted = false;
  for (const pin of stored.pins) {
    let { start: s, end: e } = pin;
    const w = s > e;
    const spans: Array<[number, number]> = w ? [[s - 1, oldLen], [0, e]] : [[s - 1, e]];
    const touched = (del || ins) > 0 && (del
      ? spans.some(([a, b]) => a < pos + del && pos < b)
      : spans.some(([a, b]) => a < pos && pos < b) || (w && (pos === 0 || pos === oldLen)));
    if (!touched && pos + del <= s - 1 && ins !== del) {
      s += ins - del;
      if (!w) e += ins - del;
      shifted = true;
    }
    if (
      !touched && s >= 1 && s <= newLen && e >= 1 && e <= newLen && (w || s <= e)
      && (!features || pin.source !== "cds" || matchStoredCds(features, pin, s, e))
    ) kept.push({ ...pin, start: s, end: e });
    else removed.push(pin);
  }
  return {
    next: kept.length ? { length: newLen, topology, pins: kept } : null,
    removed,
    moved: shifted || removed.length > 0,
  };
}

/**
 * Carry the file's pins through committed edits, in order, and save them. The
 * returned change is what Undo needs to bring back the pins the edits removed
 * and move the rest back; it is absent when no pin moved or went. A keystroke
 * of a typing run passes the sequence it edited as `run`: its change is always
 * returned, since a merged run replays every step it took.
 */
export function remapPinsForEdits(
  store: TranslationPinStore,
  filePath: string,
  edits: ReadonlyArray<{ edit: PinEdit; features?: readonly Feature[] }>,
  run?: Pick<Plasmid, "length" | "topology">,
): { removed: StoredTranslationPin[]; delta?: PinDelta } {
  let cur = store.get(filePath);
  const base = cur ?? run;
  if (!base) return { removed: [] };
  const { length, topology } = base;
  const back: PinStep[] = [];
  const removed: StoredTranslationPin[] = [];
  let moved = Boolean(run);
  for (const { edit, features } of edits) {
    const r = remapStoredFilePins(cur, edit, features);
    back.unshift({ pos: edit.pos, del: edit.ins, ins: edit.del, ...(r.removed.length ? { add: r.removed } : {}) });
    removed.push(...r.removed);
    moved ||= r.moved;
    cur = r.next;
  }
  if (store.get(filePath)) store.set(filePath, cur);
  return { removed, ...(moved ? { delta: { steps: back, length, topology } } : {}) };
}

/**
 * Replay a recorded pin change on the file's pins. Pins added since the edit
 * are carried along with the rest; the result is the change that reverses this
 * replay, or nothing when the replay moved or removed no pin. `topologies` name
 * the molecule before and after the replay when the caller knows them.
 */
export function replayPinDelta(
  store: TranslationPinStore,
  filePath: string,
  delta: PinDelta,
  features?: readonly Feature[],
  topologies?: { from: Plasmid["topology"]; to: Plasmid["topology"] },
): PinDelta | undefined {
  let length = delta.length - delta.steps.reduce((n, s) => n + s.ins - s.del, 0);
  const start = length;
  let cur = store.get(filePath);
  if (cur && cur.length !== length) cur = null;
  const to = topologies?.to ?? delta.topology;
  const from = topologies?.from ?? cur?.topology ?? to;
  const back: PinStep[] = [];
  let moved = false;
  const run = (step: PinStep, withFeatures?: readonly Feature[]): void => {
    const r = remapStoredFilePins(cur, step, withFeatures);
    length += step.ins - step.del;
    const pins = [...(r.next?.pins ?? [])];
    for (const pin of step.add ?? []) {
      if (pins.length < MAX_PINS_PER_FILE && !pins.some((q) => pinSig(q) === pinSig(pin))) pins.push(pin);
    }
    cur = pins.length ? { length, topology: to, pins } : null;
    moved ||= r.moved || Boolean(step.add?.length);
    back.unshift({ pos: step.pos, del: step.ins, ins: step.del, ...(r.removed.length ? { add: r.removed } : {}) });
  };
  for (const step of delta.steps) run(step);
  // A pinned CDS whose feature does not match in the restored note goes too.
  if (features && cur?.pins.some((pin) => pin.source === "cds")) run({ pos: 0, del: 0, ins: 0 }, features);
  store.set(filePath, cur);
  // The steps stay when a replay edits coordinates, so the reverse replay is exact even with no pin to move.
  return moved || back.some((s) => s.del || s.ins) ? { steps: back, length: start, topology: from } : undefined;
}

/** Join the pin changes of two edits whose undo entries were merged; `later` is undone first. */
export function mergePinDeltas(later: PinDelta | undefined, earlier: PinDelta | undefined): PinDelta | undefined {
  return later && earlier ? { ...earlier, steps: [...later.steps, ...earlier.steps] } : later ?? earlier;
}

/** Format one concise Notice summarizing all translation pins removed by an edit. */
export function formatRemovedPinsNotice(
  removed: readonly StoredTranslationPin[],
  preFeatures: readonly Feature[] = [],
  cause: "sequence" | "feature" = "sequence",
): string | null {
  if (!removed.length) return null;
  const labels = removed.map((pin) => {
    const name = pin.source === "cds" ? matchStoredCds(preFeatures, pin)?.feature.name : undefined;
    return name ? `${name} (${pin.start}..${pin.end})` : `${pin.start}..${pin.end} (${displayFrameLabel(`${pin.strand}${pin.frame}`)})`;
  });
  const one = labels.length === 1;
  const why = cause === "feature" ? (one ? "its feature changed" : "their features changed") : `the sequence changed inside ${one ? "it" : "them"}`;
  return one
    ? `Removed pinned translation ${labels[0]}: ${why}.`
    : `Removed ${labels.length} pinned translations (${labels.length > 3 ? `${labels.slice(0, 3).join(", ")}, and ${labels.length - 3} more` : labels.join(", ")}): ${why}.`;
}
