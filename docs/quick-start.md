# Quick start

Open a sample map, then walk through a hands-on example: create a plasmid note from an EGFP sequence, auto-annotate it, simulate an AluI restriction digest, register a plasmid stock, and inspect the linked records in Connections Center.

## Before you start

Install and enable **MolBio** in Obsidian desktop (version 1.12.7 or later). If you have not installed MolBio, follow [Install](../README.md#install). To find any command in this walkthrough, open the command palette (`Cmd/Ctrl+P`) and type `MolBio:`.

To show advanced commands in the command palette later, open **Settings → MolBio → Layout** and click **Show** beside **Customize layout**. Under **Ribbon and command palette**, turn on **Show all commands in the command palette**.

## Open your first map

1. After you enable **MolBio** in **Settings → Community plugins**, close Settings. MolBio opens its welcome screen in the main Obsidian window.
2. Select **Install pUC19 + sample notes**. MolBio opens pUC19 in the Molecular Workbench, on the **Sequence** tab.
   - If your vault already has MolBio notes, the install action is under **More actions**.
   - If the samples are already installed, Welcome has no install action. Select **Open plasmid library**, and then click the pUC19 row to open it in the Molecular Workbench.
3. Select the **Map** tab to show the circular map of pUC19.

To open the welcome screen again, run **MolBio: Help: Welcome screen**.

## Create a plasmid note

This exercise uses the 720 bp EGFP coding sequence from pEGFP-N1 (GenBank `U55762.1`, bases 679..1398). It is a short test sequence for the map, annotation, and digest steps, not a full plasmid.

1. Open the command palette and run **MolBio: New: Start with a sequence…**.
2. Select **Paste DNA → circular map**.
3. Enter `example-plasmid` in **Plasmid name** (which sets **Save as** to `example-plasmid.md`) and paste this sequence into **Sequence**:

   ```text
   ATGGTGAGCAAGGGCGAGGAGCTGTTCACCGGGGTGGTGCCCATCCTGGTCGAGCTGGAC
   GGCGACGTAAACGGCCACAAGTTCAGCGTGTCCGGCGAGGGCGAGGGCGATGCCACCTAC
   GGCAAGCTGACCCTGAAGTTCATCTGCACCACCGGCAAGCTGCCCGTGCCCTGGCCCACC
   CTCGTGACCACCCTGACCTACGGCGTGCAGTGCTTCAGCCGCTACCCCGACCACATGAAG
   CAGCACGACTTCTTCAAGTCCGCCATGCCCGAAGGCTACGTCCAGGAGCGCACCATCTTC
   TTCAAGGACGACGGCAACTACAAGACCCGCGCCGAGGTGAAGTTCGAGGGCGACACCCTG
   GTGAACCGCATCGAGCTGAAGGGCATCGACTTCAAGGAGGACGGCAACATCCTGGGGCAC
   AAGCTGGAGTACAACTACAACAGCCACAACGTCTATATCATGGCCGACAAGCAGAAGAAC
   GGCATCAAGGTGAACTTCAAGATCCGCCACAACATCGAGGACGGCAGCGTGCAGCTCGCC
   GACCACTACCAGCAGAACACCCCCATCGGCGACGGCCCCGTGCTGCTGCCCGACAACCAC
   TACCTGAGCACCCAGTCCGCCCTGAGCAAAGACCCCAACGAGAAGCGCGATCACATGGTC
   CTGCTGGAGTTCGTGACCGCCGCCGGGATCACTCTCGGCATGGACGAGCTGTACAAGTAA
   ```

4. Click **Create**. MolBio opens the note in the Molecular Workbench. Select **Map** for the circular map or **Sequence** for the bases and coordinates.

## Auto-annotate the sequence

1. With `example-plasmid` open, run **MolBio: Sequence: Auto-annotate…**.
2. Confirm that **EGFP** is selected (MolBio pre-selects the best full match) and click **Apply features**.
3. To inspect the EGFP feature's coordinates, select **Map** and click the EGFP feature.

To save your own reusable annotation references, run **MolBio: Library: Custom annotations**.

## Simulate a restriction digest

1. With `example-plasmid` open, run **MolBio: Digest: Restriction digest…**.
2. Search for **AluI** and select it. AluI cuts this EGFP sequence at eight sites; the simulated gel and fragment table update as you select enzymes.
3. Inspect each fragment's length and ends in the table. To browse other restriction enzymes, click **Change** (if the enzyme list collapsed), clear the search box, and select **All enzymes**.

## Register a plasmid stock

1. Run **MolBio: Library: Inventory**.
2. Click **Register new item**.
3. Under **Kind**, select **Plasmid stock (links to a plasmid note)**, and enter `Example plasmid stock` in **Display name**.
4. Under **Plasmid note**, type `example-plasmid`, select `example-plasmid.md`, and click **Save inventory item**.

Inventory writes a Markdown stock note linked to `example-plasmid`. For full inventory setup and tracking, see [docs/inventory-guide.md](inventory-guide.md).

## Inspect links in Connections Center

1. With `example-plasmid` open, run **MolBio: Visualize: Connections center**.
2. To view notebook relationships, including linked inventory, select **Notebook**.
3. To inspect its path and link to `example-plasmid`, select the `Example plasmid stock` node in the graph (or from **List**).

For all graph lenses and filters, see [docs/connections-center-guide.md](connections-center-guide.md).

## Next steps

- Plan a multi-part assembly with **MolBio: Cloning: Golden Gate…**. Before saving, check selected source regions, part order, junctions, and internal recognition sites in the preview. If a source note changes, review the preview again.
- Browse common workflows and their commands in [docs/feature-index.md](feature-index.md).
- Read detailed guides for imports, exports, alignments, and provenance in [docs/user-guide.md](user-guide.md).
- Connect an MCP client through [docs/non-claude-mcp-guide.md](non-claude-mcp-guide.md).
- Configure local command-line tools in [docs/custom-modules.md](custom-modules.md).
- Set up Obsidian companion plugins in [docs/companion-plugins.md](companion-plugins.md).

## Troubleshooting

- If the command palette shows no `MolBio:` entries, open **Settings → Community plugins** and confirm that **MolBio** is enabled.
- If auto-annotation finds no matches, check that you pasted the complete 720 bp example sequence.
- If the digest shows no cuts, confirm that **AluI** is selected and that the dialog targets `example-plasmid`.
- If the stock node is missing from Connections Center, reopen the stock in **MolBio: Library: Inventory** and check its **Plasmid note** link.

For bug reports and support, see [Support and contributing](../README.md#support-and-contributing).
