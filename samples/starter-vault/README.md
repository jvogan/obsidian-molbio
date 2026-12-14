# MolBio Starter Vault Samples

This folder is a copyable starter dataset for new users.
It holds the same notes and biological sample content that **Install pUC19 + sample notes** installs into an Obsidian vault:

- `pUC19.md` with the full NCBI GenBank M77789.2 sequence, features, restriction sites, digest, primer,
  and export workflows ready to test.
- `Primers.md` with common sequencing primers and a GFP primer for testing
  primer-library search and binding tracks, with a table view that updates when
  primers are saved.
- `MolBio Samples/00 - Sample Project.md` as the guided index.
- The full pET-28a(+) sequence (Novagen, from Addgene's vector database
  entry #2565) and the complete pBR322 sequence from NCBI GenBank J01749.1.
  The pBR322 map shows five annotations selected from that record: tet, rop, bla,
  the replication origin, and the bla P3 promoter.
- A sequence-backed EGFP coding fragment (GenBank U55762.1) plus linked
  protein note.
- A small MCS alignment, a multiple sequence alignment of the pMB1 origin from three vectors, a sample digest report, and a finished notebook entry that links them.
- `09 - Sample Cloning Overview.canvas` links the project, reference, notebook entry and report on one board.
- `10 - Sample Inventory.md` shows how a fictional table can link to those records. It adds no stock to Inventory.

In a new vault, the installer writes every note into a `MolBio/Samples/` folder,
including `pUC19.md` and `Primers.md`, and skips `Primers.md` when the vault
already has one at its root. This copy keeps the layout of earlier versions: the
notes sit in a top-level `MolBio Samples/` folder, which the installer keeps
using in a vault that has it, and `pUC19.md` and `Primers.md` sit at the vault
root.

Copy the contents of this directory into an Obsidian vault root, enable the
plugin, and open `pUC19.md` or `MolBio Samples/00 - Sample Project.md`.
