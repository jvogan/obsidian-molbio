/**
 * Names for translation modes and reading frames. Every control that shows
 * one (the View menu, the Sequence track select, the translation sheet, the
 * track labels beside the sequence and the status strip) takes its text from
 * here, so a frame reads the same everywhere.
 *
 * Frame labels are stored and compared with an ASCII hyphen ("-1"); only the
 * text a reader sees uses the minus sign.
 */

/** The minus sign shown in front of a reverse-strand frame. */
export const FRAME_MINUS = "−";

/** "-3" shows as "−3" and "S-3" as "S−3"; a label without a reverse sign is unchanged. */
export function displayFrameLabel(label: string): string {
  return label.replace(/^([SP]?)-(?=\d)/, `$1${FRAME_MINUS}`);
}

/** The same sign swap inside a sentence: "plain translation, frame -1" shows "frame −1". */
export function displayFrameText(text: string): string {
  return text.replace(/\bframe -(?=\d)/g, `frame ${FRAME_MINUS}`);
}

/** Values of the translation mode selects. */
export type TranslationModeValue = "none" | "cds" | "1" | "2" | "3" | "-1" | "-2" | "-3" | "3forward" | "6frame";

const FRAME_MODES = ["1", "2", "3", "-1", "-2", "-3"] as const;

/** The name of one translation mode, for example "Off", "All CDS", "Frame −2" or "6-frame". */
export function translationModeLabel(mode: TranslationModeValue): string {
  switch (mode) {
    case "none": return "Off";
    case "cds": return "All CDS";
    case "3forward": return "3 forward";
    case "6frame": return "6-frame";
    default: return `Frame ${displayFrameLabel(mode.startsWith("-") ? mode : `+${mode}`)}`;
  }
}

/** Every mode a translation select offers, in order, as [value, name] pairs. */
export function translationModeOptions(supportsCds: boolean): Array<[TranslationModeValue, string]> {
  const modes: TranslationModeValue[] = ["none", ...(supportsCds ? ["cds" as const] : []), ...FRAME_MODES, "3forward", "6frame"];
  return modes.map((mode) => [mode, translationModeLabel(mode)]);
}

/**
 * Spells out a short track label for a tooltip or an accessible name:
 * "S+1" is the selection's translation, "P−2" a pinned one, "+1" a reading frame.
 */
export function describeFrameTrackLabel(label: string): string {
  const match = /^([SP]?)([+-]\d)$/.exec(label);
  if (!match) return `Reading frame ${displayFrameLabel(label)}`;
  const frame = displayFrameLabel(match[2]);
  if (match[1] === "S") return `Selection translation, frame ${frame}`;
  if (match[1] === "P") return `Pinned translation, frame ${frame}`;
  return `Reading frame ${frame}`;
}

/** The frames a translation track covers as a short phrase: "6-frame", "3 forward" or "+1/−2". */
export function describeFrameList(frames: readonly string[]): string {
  if (frames.length === 6) return translationModeLabel("6frame");
  if (frames.length === 3 && frames.every((frame, index) => frame === `+${index + 1}`)) return translationModeLabel("3forward");
  return frames.length > 0 ? frames.map(displayFrameLabel).join("/") : "frame ?";
}
