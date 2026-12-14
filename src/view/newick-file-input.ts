import { notify } from "../util/notify";
import { registerSequenceFileDrop } from "./sequence-file-drop-target";

export const NEWICK_FILE_EXTENSIONS = ".nwk,.newick,.tree,.tre,.treefile,.contree,.txt";

export function attachNewickDrop(target: HTMLElement, read: (file: File) => void): void {
  registerSequenceFileDrop(null, target, files => {
    if (files.length !== 1) { notify.warn("Choose one Newick tree file."); return; }
    read(files[0]);
  });
}
