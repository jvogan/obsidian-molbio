/**
 * export-unnamed-names.ts — The circular map export draws every name that has
 * a collision-free spot. The rest are listed in a note at the foot of the
 * image, so a reader sees that names are missing and which ones.
 */

import type { LayoutResult, RenderedPrimer } from "../plasmid/types";
import { wrapGraphemeWords } from "../util/graphemes";

/** Painted size of the note: the map's own label size, never smaller. */
const NOTE_FONT_PX = 12;
const NOTE_LINE_HEIGHT = 15;
const NOTE_CHAR_WIDTH = 6.6;
const NOTE_MARGIN = 12;

export interface UnnamedMapNames {
  /** Feature names with no label on the map; a repeated name reads "trnH ×2". */
  features: string[];
  /** How many features that is, repeats counted. */
  featureCount: number;
  /** Cutter names with no label, repeated cutters as "EcoRI ×2". */
  cutters: string[];
  /** How many cut sites that is, repeats counted. */
  cutterCount: number;
  primers: string[];
  primerCount: number;
  /** Arrows omitted from the map, with binding coordinates and strand. */
  primerOverflow: string[];
  primerOverflowCount: number;
}

/** First-seen order, a name seen again becoming "name ×N". */
function withRepeatCounts(names: readonly string[]): string[] {
  const counts = new Map<string, number>();
  for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1);
  return [...counts].map(([name, count]) => count > 1 ? `${name} ×${count}` : name);
}

/** Inclusive binding range; start > end explicitly preserves an origin wrap. */
export function primerSiteDescription(primer: Pick<RenderedPrimer, "primerName" | "start" | "end" | "strand">): string {
  return `${primer.primerName} (${primer.start}..${primer.end}, ${primer.strand > 0 ? "forward" : "reverse"})`;
}

/** Names the layout drew no label for, including cutters left out of a grouped label. */
export function unnamedMapNames(layout: LayoutResult, withPositions = false): UnnamedMapNames {
  const outOfView = new Set(layout.labelOutOfViewIds ?? []);
  const named = new Set(layout.labels.map((label) => label.featureId));
  const unlabelled = layout.features
    .filter((feature) => !named.has(feature.id) && !outOfView.has(feature.id))
    .map((feature) => withPositions ? `${feature.source.name} (${feature.source.start}..${feature.source.end})` : feature.source.name);

  const namedSites = new Set<string>();
  for (const label of layout.enzymeLabels) {
    const members = label.memberRestrictIds?.length ? label.memberRestrictIds : label.restrictId ? [label.restrictId] : [];
    // Group text spells the ordered prefix, even when several members share
    // one enzyme name. The +N suffix represents sites, not distinct names.
    const shown = Math.max(0, members.length - (label.hiddenCount ?? 0));
    for (const id of members.slice(0, shown)) namedSites.add(id);
  }
  const unnamedSites = layout.restrictionSites
    .filter((site) => !namedSites.has(site.id) && !outOfView.has(site.id))
    .sort((a, b) => withPositions ? a.position - b.position : 0)
    .map((site) => site.digestUnavailableReason
      ? site.tooltip.replace(/\n/g, "; ")
      : withPositions ? `${site.enzyme} (after ${site.position})` : site.enzyme);
  const namedPrimers = new Set((layout.primerLabels ?? []).map((label) => label.primerId));
  const unnamedPrimers = (layout.primers ?? [])
    .filter((primer) => !namedPrimers.has(primer.id) && !outOfView.has(primer.id))
    .map((primer) => primer.primerName);
  return {
    features: withRepeatCounts(unlabelled),
    featureCount: unlabelled.length,
    cutters: withRepeatCounts(unnamedSites),
    cutterCount: unnamedSites.length,
    primers: withRepeatCounts(unnamedPrimers),
    primerCount: unnamedPrimers.length,
    primerOverflow: [...(layout.primerOverflow ?? [])].sort((a, b) => a.start - b.start).map(primerSiteDescription),
    primerOverflowCount: layout.primerOverflow?.length ?? 0,
  };
}

/** A placed abbreviation still needs its complete name printed in an export. */
export function shortenedMapFeatureNames(layout: LayoutResult): string[] {
  const labels = new Map(layout.labels.map(label => [label.featureId, label.text]));
  return withRepeatCounts(layout.features
    .filter(feature => labels.has(feature.id) && labels.get(feature.id) !== feature.source.name)
    .map(feature => feature.source.name));
}

/** Conservative fallback-font widths, in NOTE_CHAR_WIDTH columns. */
function wrapWords(text: string, maxChars: number): string[] {
  return wrapGraphemeWords(text, maxChars * NOTE_CHAR_WIDTH, NOTE_FONT_PX, "… [shortened]")
    .map((line) => line.trimEnd());
}

/**
 * One paragraph, "+5 features not labelled: A, B, …", wrapped to `maxChars`.
 * A list too long for `maxLines` keeps its first names and ends "and N more".
 */
export function unnamedMapNoteLines(noun: string, verb: string, count: number, names: readonly string[], maxChars: number, maxLines: number): string[] {
  if (names.length === 0) return [];
  const lead = `${noun === "cut" ? "" : "+"}${count} ${count === 1 ? noun : `${noun}s`} ${verb}: `;
  const render = (shown: number) => wrapWords(`${lead}${names.slice(0, shown).join(", ")}${shown < names.length ? `, and ${names.length - shown} more` : ""}`, maxChars);
  for (let shown = names.length; shown > 1; shown--) {
    const lines = render(shown);
    if (lines.length <= maxLines) return lines;
  }
  return render(1);
}

export interface UnnamedNamesNotePlan {
  lines: string[];
  /** The export's extents, grown downward only if the free band under the drawing was too short. */
  extents: { minX: number; minY: number; width: number; height: number };
  x: number;
  firstBaseline: number;
  /** Full overflow list retained in the SVG description for compact exports. */
  description?: string;
  /** Original names when a single cluster cannot fit even on its own line. */
  fullNameDescription?: string;
  fontSize?: number;
  lineHeight?: number;
}

/** Which label layers the export draws; the note lists names only for a drawn layer. */
export interface UnnamedNamesNoteLayers {
  features: boolean;
  cutters: boolean;
  compact?: boolean;
  /** Output's shorter edge; keep a detailed compact legend at least 10px. */
  drawingSize?: number;
  primers?: boolean;
}

/**
 * The note and its room, including cleavage limits for named recognition sites. A layer
 * the export turns off has no part in the note: its names were not dropped
 * for want of room.
 */
export function planUnnamedNamesNote(layout: LayoutResult, layers: UnnamedNamesNoteLayers = { features: true, cutters: true }): UnnamedNamesNotePlan | null {
  const siteNoun = layout.restrictionSites.some((site) => site.digestUnavailableReason) ? "site" : "cut";
  const all = unnamedMapNames(layout);
  const shortened = layers.features ? shortenedMapFeatureNames(layout) : [];
  // Missing labels count positions, even when the enzyme is named elsewhere.
  all.cutters = unnamedMapNames(layout, true).cutters;
  // Named recognition sites still need their span and cleavage limit in PNGs.
  // Unnamed ones already carry these details in the full-name list.
  const recognitionNotes = layers.cutters ? layout.restrictionSites
    .filter((site) => site.digestUnavailableReason)
    .map((site) => site.tooltip.replace(/\n/g, "; "))
    .filter((detail) => !all.cutters.includes(detail)) : [];
  const names: UnnamedMapNames = {
    features: layers.features ? all.features : [],
    featureCount: layers.features ? all.featureCount : 0,
    cutters: layers.cutters ? all.cutters : [],
    cutterCount: layers.cutters ? all.cutterCount : 0,
    primers: layers.primers !== false ? all.primers : [],
    primerCount: layers.primers !== false ? all.primerCount : 0,
    primerOverflow: layers.primers !== false ? all.primerOverflow : [],
    primerOverflowCount: layers.primers !== false ? all.primerOverflowCount : 0,
  };
  if (names.featureCount === 0 && names.cutterCount === 0 && names.primerCount === 0 && names.primerOverflowCount === 0 && recognitionNotes.length === 0 && shortened.length === 0) return null;
  const extents = layout.extents;
  const maxChars = Math.max(20, Math.floor((extents.width - 2 * NOTE_MARGIN) / NOTE_CHAR_WIDTH));
  // Every name is listed (a dense record such as NC_000932 leaves over a
  // hundred); the extents grow downward to hold them.
  const fullLines = [
    ...recognitionNotes.flatMap((detail) => wrapWords(detail, maxChars)),
    ...unnamedMapNoteLines("feature", "not labelled", names.featureCount, names.features, maxChars, Infinity),
    ...unnamedMapNoteLines("feature name", "shortened", shortened.length, shortened, maxChars, Infinity),
    ...unnamedMapNoteLines(siteNoun, "unlabelled", names.cutterCount, names.cutters, maxChars, Infinity),
    ...unnamedMapNoteLines("primer", "not named", names.primerCount, names.primers, maxChars, Infinity),
    ...unnamedMapNoteLines("primer arrow", "not shown", names.primerOverflowCount, names.primerOverflow, maxChars, Infinity),
  ];
  // Lowest point any name or leader reaches, from the layout's own anchors.
  const geometry = layout.geometry;
  const drawnBottom = Math.max(
    geometry.cy + geometry.ringOuter + 14,
    ...layout.labels.map((label) => label.y + 14),
    ...layout.enzymeLabels.map((label) => label.y + 7 * (label.lines?.length ?? 1) + 7),
    ...(layout.primerLabels ?? []).map((label) => label.bounds.y + label.bounds.h),
  );
  const bottom = extents.minY + extents.height;
  const fullHeight = Math.max(bottom, drawnBottom + 6 + fullLines.length * NOTE_LINE_HEIGHT + NOTE_MARGIN / 2) - extents.minY;
  const compact = layers.compact || Math.max(extents.width, fullHeight) > (layers.drawingSize ?? Infinity) * 1.1;
  const fontSize = Math.max(NOTE_FONT_PX, 10 * Math.max(extents.width, extents.height) / (layers.drawingSize ?? Infinity));
  const lineHeight = NOTE_LINE_HEIGHT * fontSize / NOTE_FONT_PX;
  const details = compact ? unnamedMapNames(layout, true) : names;
  const columns = Math.max(10, Math.floor((extents.width - 2 * NOTE_MARGIN) / (NOTE_CHAR_WIDTH * fontSize / NOTE_FONT_PX)));
  const lines = compact ? [
    ...recognitionNotes.flatMap((detail) => wrapWords(detail, columns)),
    ...unnamedMapNoteLines(siteNoun, "unlabelled", names.cutterCount, layers.cutters ? details.cutters : [], columns, Infinity),
    ...unnamedMapNoteLines("feature", "not labelled", names.featureCount, layers.features ? details.features : [], columns, Infinity),
    ...unnamedMapNoteLines("feature name", "shortened", shortened.length, shortened, columns, Infinity),
    ...unnamedMapNoteLines("primer", "not named", names.primerCount, names.primers, columns, Infinity),
    ...unnamedMapNoteLines("primer arrow", "not shown", names.primerOverflowCount, names.primerOverflow, columns, Infinity),
  ] : fullLines;
  const height = lines.length * lineHeight;
  const shortfall = Math.max(0, drawnBottom + 6 + height + NOTE_MARGIN / 2 - bottom);
  return {
    lines, fontSize, lineHeight,
    ...(compact ? { description: fullLines.join(" ") } : {}),
    ...(lines.some((line) => line.includes("… [shortened]")) ? {
      fullNameDescription: [...recognitionNotes, ...names.features, ...shortened, ...names.cutters, ...names.primers, ...names.primerOverflow].join("\n"),
    } : {}),
    extents: { ...extents, height: extents.height + shortfall },
    x: extents.minX + NOTE_MARGIN,
    // Bottom-aligned to the margin of the (possibly grown) viewBox.
    firstBaseline: bottom + shortfall - NOTE_MARGIN / 2 - (lines.length - 1) * lineHeight - 3,
  };
}

/**
 * Draw the note as plain text under the map. `reference` is a drawn feature
 * name whose fill and font the note copies, so it reads in the same ink as
 * the names on either background.
 */
export function appendUnnamedNamesNote(svg: SVGSVGElement, plan: UnnamedNamesNotePlan, reference: SVGElement | null): void {
  reference ??= svg.querySelector<SVGElement>(".molbio-center-name");
  const doc = svg.ownerDocument;
  const ns = "http://www.w3.org/2000/svg";
  const group = doc.createElementNS(ns, "g");
  group.setAttribute("data-unnamed-names-note", "true");
  if (plan.description || plan.fullNameDescription) {
    const desc = doc.createElementNS(ns, "desc");
    desc.textContent = plan.fullNameDescription ?? plan.description!;
    group.appendChild(desc);
  }
  const computed = reference && typeof getComputedStyle === "function" ? getComputedStyle(reference) : null;
  const fill = reference?.getAttribute("fill") || computed?.fill || "#2a2a2f";
  const family = reference?.style.fontFamily || reference?.getAttribute("font-family") || computed?.fontFamily || "";
  plan.lines.forEach((line, index) => {
    const text = doc.createElementNS(ns, "text") as SVGTextElement;
    text.setAttribute("x", String(plan.x));
    text.setAttribute("y", String(plan.firstBaseline + index * (plan.lineHeight ?? NOTE_LINE_HEIGHT)));
    text.setAttribute("fill", fill);
    text.setAttribute("text-anchor", "start");
    text.style.fontSize = `${plan.fontSize ?? NOTE_FONT_PX}px`;
    if (family) text.style.fontFamily = family;
    text.textContent = line;
    group.appendChild(text);
  });
  svg.appendChild(group);
}
