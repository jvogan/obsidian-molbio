/**
 * gateway-shown-wording.ts: the role words the Gateway dialog shows.
 *
 * The engine (`src/plasmid/gateway.ts`) calls the attB insert of a BP reaction
 * the "Donor", the pDONR vector the "Destination", and the attR vector of an LR
 * reaction the "Expression vector". As biology that is backwards: in BP the
 * attB insert goes into a donor vector (the pDONR), and in LR the entry clone
 * goes into a destination vector (the attR vector), which becomes an
 * expression clone only after the reaction. The engine's text also reaches
 * HTTP, MCP and saved notes, so it is not changed there: the dialog maps what
 * it shows, and only the start of a sentence, where the engine puts its role
 * label.
 */

export type GatewayShownReaction = "bp" | "lr";

const BP_START: ReadonlyArray<readonly [RegExp, string]> = [
  // reactionInputError labels
  [/^Donor plasmid\b/, "attB insert"],
  [/^Destination plasmid\b/, "Donor vector"],
  // prepareReactionPair labels ("Donor missing attB1", "Destination has 2 attP1 sites ...")
  [/^Donor\b(?! vector)/, "attB insert"],
  [/^Destination\b(?! vector)/, "Donor vector"],
  // normalizationWarnings label for the insert ("The donor ...", not "the donor vector")
  [/^The donor\b(?! vector)/, "The attB insert"],
  // prepareReactionPair's fallback, where the label sits inside the sentence
  [/^Could not normalize Donor\b(?! vector)/, "Could not normalize attB insert"],
  [/^Could not normalize Destination\b(?! vector)/, "Could not normalize donor vector"],
];

const LR_START: ReadonlyArray<readonly [RegExp, string]> = [
  [/^Expression vector\b/, "Destination vector"],
  [/^Could not normalize Expression vector\b/, "Could not normalize destination vector"],
];

/** The role names the dialog's own refresh errors use (the keys stay as saved), in the dialog's words. */
export const GATEWAY_SHOWN_ROLE: Readonly<Record<"donor" | "destination" | "entry" | "expression", string>> = {
  donor: "attB insert",
  destination: "donor vector",
  entry: "entry clone",
  expression: "destination vector",
};

/** The engine's error or note text, with its role label in the dialog's words. */
export function gatewayShownText(text: string, reaction: GatewayShownReaction): string {
  for (const [pattern, shown] of reaction === "bp" ? BP_START : LR_START) {
    if (pattern.test(text)) return text.replace(pattern, shown);
  }
  return text;
}
