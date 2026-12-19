# MolBio Starter Vault Samples

This folder is a copyable starter dataset for new users.
It holds the same notes and biological sample content that **Install pUC19 + sample notes** installs into an Obsidian vault:

- `pUC19.md` with the full NCBI GenBank M77789.2 sequence, features, restriction
  sites, digest, primer, and export workflows ready to test.
- `Primers.md` with starter primers (`M13_fwd`, `M13_rev`, `T7_fwd`, `GFP_start`)
  for testing primer-library search and binding tracks, with a live table view
  that updates when primers are saved.
- `MolBio Samples/00 - Sample Project.md` as the guided index.
- The full pET-28a(+) sequence (Novagen, from Addgene's vector database
  entry #2565) and the complete pBR322 sequence from NCBI GenBank J01749.1,
  with exact Swiss-Prot UniProt accessions on matched bacterial CDS features
  (`lacI`, `rop`, `TetA`, and pBR322 `AmpR`) for structure lookup.
  The pBR322 map shows five annotations selected from that record: tet, rop, bla,
  the replication origin, and the bla P3 promoter.
- A sequence-backed EGFP coding fragment (GenBank U55762.1) plus linked
  protein note.
- `11 - pET28a-EGFP.md`, a saved Gibson assembly product with recorded parts,
  overlap junctions, and parent lineage ready to inspect in **Cloning → Graphical**.
- A small MCS alignment, a DNA multiple sequence alignment of the pMB1 origin
  from three vectors (with UPGMA guide tree), a five-sequence fluorescent protein
  MSA with guide tree and derived column-distance Newick tree for **Compare trees**,
  a sample digest report, and a finished notebook entry that links them.
- `13 - pUC19 MCS Sanger Review.md` paired with two deterministic synthetic
  `.ab1` chromatograms spanning the pUC19 MCS (233–289) in frame +3 (`lacZ-α`),
  flagged with synthetic trace metadata so they render as simulated chromatograms
  without qualifying as measured verification evidence.
- `14 - Gibson Assembly Protocol.md`, `15 - Gibson 2009 Assembly Paper.md`, and
  `16 - Sample Colony Screen Plate.csv` showing protocol, citation/article, and
  96-well plate layout workflows without adding any stocks to Inventory.
- `09 - Sample Cloning Overview.canvas` links the project, reference, notebook entry and report on one board.
- `10 - Sample Inventory.md` shows how a fictional table can link to those records. It adds no stock to Inventory.

In a new vault, the installer writes every note into a `MolBio/Samples/` folder,
including `pUC19.md` and `Primers.md`, and skips `Primers.md` when the vault
already has one at its root. On **Home**, choose **Explore samples** to jump
directly to the sample project, maps, alignments, and reports. This copy keeps
the layout of earlier versions: the notes sit in a top-level `MolBio Samples/`
folder, which the installer keeps using in a vault that has it, and `pUC19.md`
and `Primers.md` sit at the vault root.

Copy the contents of this directory into an Obsidian vault root, enable the
plugin, and open `pUC19.md` or `MolBio Samples/00 - Sample Project.md`.
