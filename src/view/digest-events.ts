import type {
  SavedEnzymeSetMutationReason,
  SavedRestrictionEnzymeSet,
} from "../plasmid/saved-enzyme-sets";

export const MOLBIO_DIGEST_SELECTED_ENZYMES_EVENT = "molbio-digest-selected-enzymes-change";
export const MOLBIO_DIGEST_SAVED_ENZYME_SETS_EVENT = "molbio-digest-saved-enzyme-sets-change";
export const MOLBIO_DIGEST_CUSTOM_RESTRICTION_ENZYMES_EVENT = "molbio-digest-custom-restriction-enzymes-change";

export type DigestSelectedEnzymesChangeReason =
  | "initial"
  | "load-set"
  | "save-set"
  | "delete-set"
  | "clear"
  | "quick-select"
  | "chip-toggle"
  | "custom-enzyme";

export interface DigestSelectedEnzymesChange {
  enzymes: readonly string[];
  reason: DigestSelectedEnzymesChangeReason;
  filePath: string;
  savedEnzymeSetName?: string;
}

export type DigestSavedEnzymeSetsChangeReason = SavedEnzymeSetMutationReason;

export interface DigestSavedEnzymeSetsChange {
  sets: readonly SavedRestrictionEnzymeSet[];
  reason: DigestSavedEnzymeSetsChangeReason;
  filePath: string;
}
