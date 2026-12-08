import { FuzzySuggestModal, type App, type TFile } from "obsidian";
import { FASTA_FILE_EXTENSIONS, GENBANK_FILE_EXTENSIONS, MSA_ALIGNMENT_FILE_EXTENSIONS } from "./sequence-file-formats";

export type VaultSequenceFileFormat = "FASTA" | "GenBank" | "SnapGene" | "alignment";
const EXTENSIONS: Record<VaultSequenceFileFormat, readonly string[]> = {
  FASTA: FASTA_FILE_EXTENSIONS,
  GenBank: GENBANK_FILE_EXTENSIONS,
  SnapGene: ["dna"],
  alignment: MSA_ALIGNMENT_FILE_EXTENSIONS,
};

export class VaultSequenceFilePicker extends FuzzySuggestModal<TFile> {
  private readonly files: TFile[];

  constructor(app: App, format: VaultSequenceFileFormat, private readonly choose: (file: TFile) => void) {
    super(app);
    this.containerEl.addClass("molbio-dialog-layer");
    this.setPlaceholder(`Search ${format} files…`);
    const extensions = EXTENSIONS[format];
    this.files = app.vault.getFiles()
      .filter((file) => extensions.includes(file.extension.toLowerCase()))
      .sort((a, b) => a.path.localeCompare(b.path));
    if (!this.files.length) this.emptyStateText = `No ${format} files in this vault.`;
  }

  getItems(): TFile[] { return this.files; }
  getItemText(file: TFile): string { return file.path; }
  onChooseItem(file: TFile): void { this.choose(file); }
}
