import { type EditorState, type Extension, type Range, StateField } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, WidgetType } from "@codemirror/view";
import type { InventoryItem } from "./notebook-inventory";
// @ts-expect-error TS5097 -- direct Node test imports use the explicit TypeScript path.
import { localDateTime } from "./util/local-date.ts";
// @ts-expect-error TS5097 -- direct Node test imports use the explicit TypeScript path.
import { markdownBodyLines } from "./util/markdown-body-lines.ts";

const START = "<!-- molbio:cloning-provenance:start -->";
const END = "<!-- molbio:cloning-provenance:end -->";

type Span = { from: number; to: number };
/** An inventory note's front matter text, where its body starts, and its metadata block. */
type Parts = { head: string; body: number; block: Span | null };

/**
 * Split an inventory note for display, or null when its front matter does
 * not say `molbio-kind: inventory` (other notes render as before).
 *
 * The metadata block (an HTML-comment marker, a `%%` comment, a heading and a
 * JSON fence) holds the note's record for revision checks. Reading view hides
 * it; Live Preview would show it as dimmed source.
 */
export function inventoryNoteParts(text: string): Parts | null {
  const fm = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  if (!fm || !/^molbio-kind:[ \t]*["']?inventory["']?[ \t]*\r?$/m.test(fm[1])) return null;
  // The writer puts the block's markers on their own lines.
  const from = text.indexOf("\n" + START, fm[0].length - 1) + 1;
  const to = text.indexOf(END, from) + END.length;
  return { head: fm[1], body: fm[0].length, block: from && to > from + START.length && (to === text.length || text[to] === "\n" || text[to] === "\r") ? { from, to } : null };
}

/**
 * Whether the reading-view section starting at `lineStart` is the first one
 * after an inventory note's front matter, where the item card goes.
 */
export function inventoryCardSection(text: string, lineStart: number): boolean {
  const parts = inventoryNoteParts(text);
  if (!parts) return false;
  const lines = text.split("\n");
  const bodyLine = text.slice(0, parts.body).split("\n").length - 1;
  return lineStart >= bodyLine && lines.slice(bodyLine, lineStart).every((line) => !line.trim());
}

/** Draws the item card into `el`; returns a function that stops its listeners. */
export type InventoryCardRenderer = (el: HTMLElement, view: EditorView) => () => void;

type CardEl = HTMLElement & { stop?: () => void };

class CardWidget extends WidgetType {
  readonly head: string;
  readonly render: InventoryCardRenderer;
  constructor(head: string, render: InventoryCardRenderer) { super(); this.head = head; this.render = render; }
  eq(other: CardWidget): boolean { return other.head === this.head; }
  toDOM(view: EditorView): HTMLElement {
    const el: CardEl = document.createElement("div");
    el.stop = this.render(el, view);
    return el;
  }
  destroy(el: CardEl): void { el.stop?.(); }
}

// Cheap check first: most notes are not inventory items, and this runs per edit.
function findParts(state: EditorState): Parts | null {
  return /molbio-kind:[ \t]*["']?inventory/.test(state.doc.sliceString(0, 4096))
    ? inventoryNoteParts(state.doc.toString()) : null;
}

/** Where the writer's exact operation stamp lines sit, including in a lazy list or quote continuation. */
function operationStamps(state: EditorState, parts: Parts | null): Array<[number, number]> {
  const text = state.doc.toString();
  if (!parts || !text.includes("%% molbio-inventory-operation: ")) return [];
  return markdownBodyLines(text)
    .filter(line => line.block === "markdown" && /^%% molbio-inventory-operation: [A-Za-z0-9][A-Za-z0-9._-]{1,127} %%$/.test(line.text))
    .map((line): [number, number] => [line.start, line.start + line.text.length]);
}

/** The stamps a caret touches, as a key: a stamp the caret reaches shows, as an Obsidian comment does, so typing beside it lands on it. */
function openStamps(state: EditorState, stamps: Array<[number, number]>): string {
  return stamps.map(([from, to], i) => state.selection.ranges.some(r => r.empty && r.head >= from && r.head <= to) ? i : "").join(",");
}

function decorate(state: EditorState, livePreview: StateField<boolean>, parts: Parts | null, card: InventoryCardRenderer | undefined, stamps: Array<[number, number]>): DecorationSet {
  if (!parts || !state.field(livePreview, false)) return Decoration.none;
  const out: Range<Decoration>[] = card ? [Decoration.widget({ widget: new CardWidget(parts.head, card), block: true, side: -1 }).range(parts.body)] : [];
  if (parts.block) out.push(Decoration.replace({ block: true }).range(parts.block.from, parts.block.to));
  // Reading view already omits Obsidian comments. Hide the stamp in Live
  // Preview too, leaving ordinary comments, code examples and Source mode alone.
  const open = openStamps(state, stamps).split(",");
  stamps.forEach(([from, to], i) => { if (open[i] === "") out.push(Decoration.replace({ block: true }).range(from, to)); });
  return Decoration.set(out, true);
}

/**
 * In Live Preview, an inventory note opens with its item card (when `card` is
 * given) and hides its stored metadata block. The file is never changed;
 * Source mode shows every line, so the block stays editable there.
 */
export function inventoryNoteLivePreview(livePreview: StateField<boolean>, card?: InventoryCardRenderer): Extension {
  const make = (state: EditorState, parts = findParts(state), stamps = operationStamps(state, parts)) =>
    ({ parts, stamps, open: openStamps(state, stamps), deco: decorate(state, livePreview, parts, card, stamps) });
  return StateField.define<{ parts: Parts | null; stamps: Array<[number, number]>; open: string; deco: DecorationSet }>({
    create: (state) => make(state),
    update: (value, tr) => tr.docChanged ? make(tr.state)
      : tr.state.field(livePreview, false) !== tr.startState.field(livePreview, false)
        || (tr.selection && value.stamps.length > 0 && openStamps(tr.state, value.stamps) !== value.open) ? make(tr.state, value.parts, value.stamps) : value,
    provide: (field) => EditorView.decorations.from(field, (value) => value.deco),
  });
}

/** The short name of the local time zone at `date`, such as "CST". */
export function timeZoneLabel(date: Date): string {
  return new Intl.DateTimeFormat(undefined, { timeZoneName: "short" }).formatToParts(date)
    .find((part) => part.type === "timeZoneName")?.value ?? "";
}

/** A time as local date and clock to the minute, or "" when it does not parse. */
export function localMinute(value: number | string | undefined): string {
  const date = new Date(value ?? NaN);
  return Number.isFinite(date.getTime()) ? localDateTime(date).slice(0, 16) : "";
}

/** A card fact: label, value, and an optional tooltip. */
export type CardFact = [label: string, value: string, title?: string];

/**
 * The facts an inventory item card shows, leaving out what the note does not
 * record. `main` is what a scientist opens the note to read; `quiet` is the
 * provenance line, where Created is the date and its tooltip the full time.
 */
export function inventoryCardFacts(item: InventoryItem, zone: string): { main: CardFact[]; quiet: CardFact[] } {
  const loc = item.location ?? {};
  const created = localMinute(item.createdAt);
  const keep = (facts: Array<[string, string | undefined, string?]>) => facts.filter((fact): fact is CardFact => !!fact[1]);
  return {
    main: keep([
      ["On hand", item.amount],
      ["Concentration", item.concentration],
      ["Location", [loc.freezer, loc.shelf, loc.box, loc.well].filter(Boolean).join(" / ")],
    ]),
    quiet: keep([["Created", created.slice(0, 10), `${created} ${zone}`], ["Lot", item.lot], ["Vendor", item.vendor]]),
  };
}

