---
type: molbio-project
molbio-kind: other
molbio-research-kind: project
molbio-review-status: open
molbio_id: "mbp_sample_workspace"
project: MolBio sample workspace
tags:
  - molbio
  - sample
  - project
---

# MolBio Sample Workspace

Try pUC19, pET-28a(+), pBR322, and an assembled pET-28a(+)-EGFP construct, each backed by public sequences. The project also includes a GFP fragment and protein, DNA and protein alignments, a synthetic Sanger review, a saved digest report, a finished notebook entry, a protocol, a reference article, and a 96-well plate layout.

## Your First Saved Workflow

1. **Source:** Click [[pUC19.md|pUC19]] to open the Workbench. If you see the note instead, click the microscope icon (**Open in workbench**) in the note's header. Check that pUC19 is 2,686 bp, then choose **Cloning** and **Restriction digest**.
2. **Analyze and review:** Select EcoRI and HindIII. Inspect the fragment sizes, cut positions, and predicted gel. This is an in-silico prediction, not an experimental verification.
3. **Save the result:** Click **Save digest result**, then **Open report** in the notice. If the notice is gone, close the dialog and open the report from the file list. Check that it links to pUC19.
4. **Record your decision:** Return to this project and click **New entry in this project**. Enter a title such as pUC19 digest review, choose **Structured experiment**, and select pUC19 in **Linked plasmid**. Click **Create entry**, then write your interpretation and add a wikilink to the saved report.
   [[MolBio Samples/03 - pUC19 Digest Review.md|pUC19 Digest Review]] shows a finished entry.
5. **Reopen:** On **Home**, click **Notebook**. Search for your entry title and open it. Follow its plasmid and report links to confirm the source, result, and your interpretation stay connected after the dialog closes.

## Repeat With Your Own Sequence

On **Home**, click **Start with a sequence**. Under **Import**, choose **GenBank** for a .gb/.gbk file with annotations or **FASTA** for a .fasta/.fa file. To paste instead, use **Paste DNA → circular map** (plasmid) / **Paste DNA → linear map** (fragment) on the first screen. Confirm the imported name, topology, and sequence length before repeating the workflow above. In **Linked plasmid**, choose your own construct instead of pUC19.

## Explore Next

- With a plasmid open in the Workbench, choose **Cloning**, then **Design primers** to generate primer pairs.
- Open [[MolBio Samples/04 - GFP Coding Fragment.md|GFP Coding Fragment]] and translate the CDS or design primers.
- Open [[MolBio Samples/05 - GFP Protein.md|GFP Protein]] to inspect a protein note in Notebook.
- Open [[MolBio Samples/11 - pET28a-EGFP.md|pET-28a(+)-EGFP]] in the Workbench (and **Cloning → Graphical** in a local vault) to inspect the assembled construct, fusion ORF, and Gibson primers.
- Open [[MolBio Samples/06 - MCS Alignment.md|MCS Alignment]] to see an inline alignment block.
- Open [[MolBio Samples/08 - Origin of Replication MSA.md|Origin of Replication MSA]] or [[MolBio Samples/12 - Fluorescent Protein MSA.md|Fluorescent Protein MSA]] to inspect DNA and protein alignments, guide trees, and tree comparison.
- Open [[MolBio Samples/13 - pUC19 MCS Sanger Review.md|pUC19 MCS Sanger Review]] to inspect simulated demonstration chromatograms aligned across the pUC19 MCS.
- Open [[MolBio Samples/07 - Sample Digest Report.md|Sample Digest Report]] to see a durable workflow report.
- Open [[MolBio Samples/14 - Gibson Assembly Protocol.md|Gibson Assembly Protocol]] and [[MolBio Samples/15 - Gibson 2009 Assembly Paper.md|Gibson 2009 Assembly Paper]] to explore research notes and citations, or inspect the companion `16 - Sample Colony Screen Plate.csv` in the sample folder with **Plate map**.
- Open [[Primers.md|Primers]] to test primer-library search and primer binding tracks.

> [!tip] Next steps
> On **Home**, choose a starting point.
> - **New entry** opens templates for experiments, protocols, and other entries.
> - **Plasmids** opens the plasmid library.
> - **Notebook** lists entries, plasmids, proteins, and reports.

## Sample Files

| File | What it demonstrates |
| --- | --- |
| [[pUC19.md]] | Complete public plasmid sequence, feature map, digest, primers, exports |
| [[MolBio Samples/01 - pET28a Expression Vector.md\|pET-28a(+) Expression Vector]] | Complete public pET-28a(+) sequence (Novagen); T7 expression features |
| [[MolBio Samples/02 - pBR322.md\|pBR322]] | Complete pBR322 sequence from GenBank J01749.1 |
| [[MolBio Samples/03 - pUC19 Digest Review.md\|pUC19 Digest Review]] | Finished structured notebook entry linked to pUC19 and the digest report |
| [[MolBio Samples/04 - GFP Coding Fragment.md\|GFP Coding Fragment]] | Linear DNA with a translatable CDS |
| [[MolBio Samples/05 - GFP Protein.md\|GFP Protein]] | Protein note with source metadata |
| [[MolBio Samples/06 - MCS Alignment.md\|MCS Alignment]] | Inline sequence alignment |
| [[MolBio Samples/08 - Origin of Replication MSA.md\|Origin of Replication MSA]] | Multiple sequence alignment of three public vectors |
| [[MolBio Samples/07 - Sample Digest Report.md\|Sample Digest Report]] | Operation-report indexing and review |
| `09 - Sample Cloning Overview.canvas` | On **Home**, choose **Explore samples** and open **Cloning scheme** to see how the notes connect. |
| [[MolBio Samples/10 - Sample Inventory.md\|Sample Inventory]] | A fictional table of linked records, separate from your stock list |
| [[MolBio Samples/11 - pET28a-EGFP.md\|pET-28a(+)-EGFP]] | Saved Gibson assembly with parent lineage, fusion ORF, and Gibson primers |
| [[MolBio Samples/12 - Fluorescent Protein MSA.md\|Fluorescent Protein MSA]] | Five-protein alignment with ClustalX coloring, guide tree, and tree comparison |
| [[MolBio Samples/13 - pUC19 MCS Sanger Review.md\|pUC19 MCS Sanger Review]] | Simulated Sanger chromatograms aligned over the pUC19 MCS (non-evidence demo) |
| [[MolBio Samples/14 - Gibson Assembly Protocol.md\|Gibson Assembly Protocol]] | Structured protocol linked to sources, article citation, and construct |
| [[MolBio Samples/15 - Gibson 2009 Assembly Paper.md\|Gibson 2009 Assembly Paper]] | Literature note with DOI and citation metadata for Articles & Citations |
| `16 - Sample Colony Screen Plate.csv` | Companion 96-well plate layout CSV in the sample folder (zero stock added) |
| [[Primers.md\|Primers]] | Primer library search, saved primer metadata, and binding-track demos |

## Review

- [ ] Open Notebook and confirm the samples appear in the saved views.
- [ ] Run one digest or primer workflow from pUC19.
- [ ] Reopen your saved entry and follow its links to the source and report.
- [ ] Repeat with your own imported or pasted sequence.
