export type SequenceSelectionActionId =
  | "sequence-search"
  | "sequence-jump"
  | "copy-selection"
  | "copy-selection-rc"
  | "copy-selection-fasta"
  | "create-rc-note-from-selection"
  | "reverse-complement-selection"
  | "translate-selection"
  | "reverse-translate-selection"
  | "bookmark-selection"
  | "create-feature-from-selection"
  | "create-primer-from-selection"
  | "design-primers-from-selection"
  | "pcr-from-selection"
  | "blast-selection"
  | "align-selection"
  | "replace-selection"
  | "insert-before-selection"
  | "insert-after-selection"
  | "delete-selection";

export interface SequenceSelectionActionDescriptor {
  id: SequenceSelectionActionId;
  label: string;
  icon?: string;
  tone?: "primary" | "danger" | "secondary";
  /**
   * Optional help text. Surfaces as the `title` and `aria-label` on the
   * rendered button (via `renderWorkbenchActionButton`), giving screen
   * readers and hover-tooltips a sentence-level hint instead of just the
   * short label. Defaults to the label when omitted, so existing call
   * sites (e.g. `linear-render.ts` which only reads `.label`) stay
   * unchanged.
   */
  description?: string;
}

export const SEQUENCE_SELECTION_ACTION_DESCRIPTORS: SequenceSelectionActionDescriptor[] = [
  { id: "sequence-search", label: "Search", icon: "search", description: "Search within the active sequence." },
  { id: "sequence-jump", label: "Jump", icon: "locate-fixed", description: "Jump to a specific sequence position." },
  { id: "copy-selection", label: "Copy", icon: "copy", tone: "primary", description: "Copy the selected sequence to the clipboard." },
  { id: "copy-selection-rc", label: "Copy RC", icon: "flip-horizontal-2", description: "Copy the reverse complement of the selection." },
  { id: "copy-selection-fasta", label: "FASTA", icon: "align-left", description: "Copy the selection as FASTA." },
  { id: "create-rc-note-from-selection", label: "Create RC note", icon: "copy-plus", description: "Create a new note from the reverse-complemented selection." },
  { id: "reverse-complement-selection", label: "Reverse-complement in place", icon: "flip-horizontal-2", description: "Reverse-complement the selected bases and remap contained feature strands." },
  { id: "translate-selection", label: "Translate", icon: "languages", description: "Translate the selection live; frame chips pick +1 to -3." },
  // Not protein-to-DNA: it reads the bottom strand. The old "Rev translate" label said otherwise.
  { id: "reverse-translate-selection", label: "Translate reverse strand", icon: "repeat-2", description: "Translate the selection's reverse strand, frame -1." },
  { id: "bookmark-selection", label: "Bookmark", icon: "bookmark-plus", description: "Bookmark the current selection range." },
  { id: "create-feature-from-selection", label: "+ Feature", icon: "plus-square", description: "Create a new feature from the selection." },
  { id: "create-primer-from-selection", label: "+ Primer", icon: "test-tube-diagonal", description: "Create a primer from the selection." },
  // Same names as the Tools rail, Cloning tab and command palette.
  { id: "design-primers-from-selection", label: "Design primers", icon: "test-tubes", description: "Design a primer pair for the selected feature or range." },
  { id: "pcr-from-selection", label: "PCR", icon: "flask-conical", description: "Run virtual PCR with primers designed for the selection." },
  { id: "blast-selection", label: "BLAST", icon: "rocket", description: "BLAST the selection against NCBI." },
  { id: "align-selection", label: "Align to…", icon: "git-compare", description: "Align the selection, or the whole record, to another sequence." },
  { id: "replace-selection", label: "Replace", icon: "replace", description: "Replace the selected bases with new sequence." },
  { id: "insert-before-selection", label: "Insert before", icon: "arrow-left-from-line", description: "Insert sequence before the selection." },
  { id: "insert-after-selection", label: "Insert after", icon: "arrow-right-from-line", description: "Insert sequence after the selection." },
  { id: "delete-selection", label: "Delete bases", icon: "trash-2", tone: "danger", description: "Delete the selected bases." },
];

export function getSequenceSelectionDescriptor(
  id: SequenceSelectionActionId,
): SequenceSelectionActionDescriptor | undefined {
  return SEQUENCE_SELECTION_ACTION_DESCRIPTORS.find((action) => action.id === id);
}
