import type { App, EventRef } from "obsidian";
import { notify } from "../util/notify";
import { parsePlasmidBlock } from "../plasmid/parse";
import type { Feature, Plasmid } from "../plasmid/types";
import type { SequenceEditPreview } from "../plasmid/sequence-edit";
import {
  formatRemovedPinsNotice,
  pinEditsOfPreview,
  pinStoreFor,
  remapPinsForEdits,
  replayPinDelta,
  type PinDelta,
  type PinEdit,
} from "../plasmid/translation-pins";

type PinEditStep = { edit: PinEdit; features?: readonly Feature[] };

/**
 * Carry a note's pins through the steps of a write that has already landed,
 * with one Notice naming the pins it removed. The result is the change Undo
 * and Redo replay; it is absent when no pin moved or went.
 */
export function followPins(
  app: object,
  filePath: string,
  steps: readonly PinEditStep[],
  preFeatures?: readonly Feature[],
  cause?: "sequence" | "feature",
  run?: Pick<Plasmid, "length" | "topology">,
): PinDelta | undefined {
  const store = pinStoreFor(app);
  if (!store.get(filePath) && !run) return undefined;
  const { removed, delta } = remapPinsForEdits(store, filePath, steps, run);
  const text = formatRemovedPinsNotice(removed, preFeatures, cause);
  if (text) notify.ok(text);
  return delta;
}

/**
 * Follow pins through sequence edits made by the engine, in the order they were
 * applied. A keystroke of a typing run (`typing`) always gets its change back.
 */
export function followPinsThroughEdits(
  app: object,
  filePath: string,
  previews: readonly SequenceEditPreview[],
  preFeatures?: readonly Feature[],
  typing?: boolean,
): PinDelta | undefined {
  const first = previews[0];
  return followPins(app, filePath, previews.flatMap((p) => {
    const edits = pinEditsOfPreview(p);
    return edits.map((edit, i) => ({ edit, features: i === edits.length - 1 ? p.nextPlasmid.features : undefined }));
  }), preFeatures, undefined, typing && first
    ? { length: first.nextPlasmid.length - first.delta, topology: first.nextPlasmid.topology }
    : undefined);
}

/** A change that rewrites the sequence (reverse complement, rotation) removes the note's pins. */
export function dropPinsForRewrite(
  app: object,
  filePath: string,
  preFeatures?: readonly Feature[],
): PinDelta | undefined {
  const length = pinStoreFor(app).get(filePath)?.length ?? 0;
  return followPins(app, filePath, [{ edit: { pos: 0, del: length, ins: length } }], preFeatures);
}

/** Follow pins through a feature edit: a pinned CDS that no longer matches its feature goes. */
export function followPinsThroughFeatureEdit(
  app: object,
  filePath: string,
  features: readonly Feature[],
  preFeatures?: readonly Feature[],
): PinDelta | undefined {
  return followPins(app, filePath, [{ edit: { pos: 0, del: 0, ins: 0 }, features }], preFeatures, "feature");
}

/**
 * Follow a note's pins through a feature edit that left `afterBlock` (the plasmid
 * block body). A note with no pinned CDS is not parsed.
 */
export function followPinsThroughFeatureBlock(
  app: object,
  filePath: string,
  afterBlock: string,
  beforeBlock?: string,
): { pinDelta?: PinDelta } {
  if (!pinStoreFor(app).get(filePath)?.pins.some((pin) => pin.source === "cds")) return {};
  const after = parsePlasmidBlock(afterBlock);
  const before = beforeBlock ? parsePlasmidBlock(beforeBlock) : null;
  const pinDelta = after.ok
    ? followPinsThroughFeatureEdit(app, filePath, after.plasmid.features, before?.ok ? before.plasmid.features : undefined)
    : undefined;
  return pinDelta ? { pinDelta } : {};
}

/**
 * The pin change that carries `current` to `target` when their sequences differ
 * by one stretch: the bases the two share at both ends stay put.
 */
function pinDeltaBetween(from: ReturnType<typeof parsePlasmidBlock>, target: ReturnType<typeof parsePlasmidBlock>): PinDelta | undefined {
  const a = from.ok ? from.plasmid.sequence : undefined;
  const b = target.ok ? target.plasmid.sequence : undefined;
  if (!target.ok || !a || !b || a === b) return undefined;
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  return {
    steps: [{ pos: head, del: a.length - head - tail, ins: b.length - head - tail }],
    length: b.length,
    topology: target.plasmid.topology,
  };
}

/**
 * Replay the pin change an undo or redo entry recorded (or, for an entry that
 * recorded none, the one its sequence change implies) on the note's pins. The
 * result belongs in the entry that reverses this replay.
 */
export function replayEntryPins(
  app: object,
  filePath: string,
  entry: { pinDelta?: PinDelta; snapshot: string },
  currentBlock: string,
): PinDelta | undefined {
  const store = pinStoreFor(app);
  const pins = store.get(filePath);
  if (!pins && !entry.pinDelta) return undefined;
  const target = parsePlasmidBlock(entry.snapshot);
  const from = parsePlasmidBlock(currentBlock);
  const topologies = from.ok && target.ok ? { from: from.plasmid.topology, to: target.plasmid.topology } : undefined;
  // A change of topology rewrites the molecule, so every pin goes with it, as for any other rewrite.
  const rewrite = pins && topologies && topologies.from !== topologies.to
    ? { steps: [{ pos: 0, del: pins.length, ins: pins.length }], length: pins.length, topology: topologies.to }
    : undefined;
  const delta = entry.pinDelta ?? rewrite ?? pinDeltaBetween(from, target)
    ?? (pins ? { steps: [], length: pins.length, topology: pins.topology } : undefined);
  return delta ? replayPinDelta(store, filePath, delta, target.ok ? target.plasmid.features : undefined, topologies) : undefined;
}

/** Keep the pins of a note, or of every note in a folder, through rename and delete, whether or not a Workbench is open. */
export function registerPinPathSync(app: App, register: (ref: EventRef) => void): void {
  const store = pinStoreFor(app);
  register(app.vault.on("rename", (file, oldPath) => store.move(oldPath, file.path)));
  register(app.vault.on("delete", (file) => store.drop(file.path)));
}
