/**
 * Golden Gate: a selection on a circular vector can mean two parts.
 *
 * Opening Golden Gate with pUC19's MCS (233..289) selected is ambiguous: taking
 * the selection as the part gives the 57 bp MCS alone and discards the 2,629 bp
 * backbone, yet the selection can also mean "this is my insert". The part row
 * therefore offers both: the selection as the part, or the backbone outside it.
 * These helpers compute the two ranges and the default; the modal only renders them.
 */

import type { Feature } from "../plasmid/types";

export type GoldenGateSelectionChoice = "selection" | "backbone";

export interface GoldenGateSeedSelection {
  /** Source the selection was made on (`vault:<path>`). */
  source: string;
  start: number;
  end: number;
  strand: 1 | -1;
}

export interface GoldenGateSelectionChoiceOption {
  choice: GoldenGateSelectionChoice;
  start: number;
  end: number;
  length: number;
  strand: 1 | -1;
  /** Short control label, for example "Selection as part". */
  label: string;
  /** Range and length, for example "233–289, 57 bp". */
  detail: string;
}

const MCS_NAME = /\b(mcs|polylinker|multiple[\s-]*cloning)\b/i;

function circularSpanLength(start: number, end: number, length: number): number {
  return start <= end ? end - start + 1 : length - start + 1 + end;
}

function formatRange(start: number, end: number, length: number): string {
  return `${start.toLocaleString()}–${end.toLocaleString()}, ${length.toLocaleString()} bp`;
}

/**
 * The two parts a selection on a circular source can name. Null when the
 * source is not circular, the selection is empty, or it covers the whole
 * circle (there is no backbone outside it).
 */
export function goldenGateSelectionChoiceOptions(
  selection: Pick<GoldenGateSeedSelection, "start" | "end" | "strand">,
  sourceLength: number,
  topology: string | undefined,
): [GoldenGateSelectionChoiceOption, GoldenGateSelectionChoiceOption] | null {
  if (topology !== "circular" || sourceLength < 2) return null;
  const { start, end } = selection;
  if (start < 1 || end < 1 || start > sourceLength || end > sourceLength) return null;
  const selected = circularSpanLength(start, end, sourceLength);
  if (selected >= sourceLength) return null;
  const backboneStart = end === sourceLength ? 1 : end + 1;
  const backboneEnd = start === 1 ? sourceLength : start - 1;
  const backboneLength = sourceLength - selected;
  return [
    {
      choice: "selection",
      start,
      end,
      length: selected,
      strand: selection.strand,
      label: "Selection as part",
      detail: formatRange(start, end, selected),
    },
    {
      choice: "backbone",
      start: backboneStart,
      end: backboneEnd,
      length: backboneLength,
      strand: 1,
      label: "Backbone outside it",
      detail: formatRange(backboneStart, backboneEnd, backboneLength),
    },
  ];
}

/** True when an annotated MCS or polylinker contains the whole selection. */
export function selectionInsideAnnotatedMcs(
  selection: Pick<GoldenGateSeedSelection, "start" | "end">,
  features: readonly Pick<Feature, "name" | "type" | "start" | "end">[] | undefined,
): boolean {
  if (!features || selection.start > selection.end) return false;
  return features.some((feature) =>
    (MCS_NAME.test(feature.name) || MCS_NAME.test(String(feature.type)))
    && feature.start <= feature.end
    && feature.start <= selection.start
    && selection.end <= feature.end);
}

/**
 * Backbone when the part sits in the vector position or the selection lies
 * inside an annotated MCS; otherwise the selection is the part.
 */
export function defaultGoldenGateSelectionChoice(input: {
  selection: Pick<GoldenGateSeedSelection, "start" | "end">;
  features: readonly Pick<Feature, "name" | "type" | "start" | "end">[] | undefined;
  vectorPosition: boolean;
}): GoldenGateSelectionChoice {
  if (input.vectorPosition) return "backbone";
  return selectionInsideAnnotatedMcs(input.selection, input.features) ? "backbone" : "selection";
}

/** Which option the entry's current range matches, or null after a manual edit. */
export function activeGoldenGateSelectionChoice(
  range: { rangeStart: number; rangeEnd: number },
  options: readonly GoldenGateSelectionChoiceOption[],
): GoldenGateSelectionChoice | null {
  const match = options.find((option) => option.start === range.rangeStart && option.end === range.rangeEnd);
  return match ? match.choice : null;
}
