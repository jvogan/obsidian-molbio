# Quick start

Open a sample map, then walk through a hands-on example: create a plasmid note from an EGFP sequence, auto-annotate it, simulate an AluI restriction digest, register a plasmid stock, and inspect the linked records in Connections Center.

## Before you start

Install and enable **MolBio** in Obsidian desktop (version 1.12.7 or later). If you have not installed MolBio, follow [Install](../README.md#install). To find any command in this walkthrough, open the command palette (`Cmd/Ctrl+P`) and type `MolBio:`.

To show advanced commands in the command palette later, open **Settings → MolBio → Layout** and click **Show** beside **Customize layout**. Under **Ribbon and command palette**, turn on **Show all commands in the command palette**.

## Open your first map

1. After you enable **MolBio** in **Settings → Community plugins**, close Settings. On the welcome screen, choose **Open Home** to see Home with the project sidebar.
2. Select **Explore samples** on Home or Welcome. You can also select **Samples** in the sidebar or run **MolBio: Open: Explore samples**.
3. Check the folder shown, then select **Install samples** or **Add missing samples** if offered. MolBio leaves existing files unchanged.
4. Select **Open** beside **pUC19 map**. The Molecular Workbench opens on **Map**.

Reopen **Explore samples** to view a saved **Multiple sequence alignment (MSA)** or the **Cloning scheme** in Obsidian Canvas. **Sample inventory** opens a fictional table of links. It adds no stocks to Inventory.

To return to Home, use the house icon on the ribbon, **Open MolBio Home** in an empty tab, or **MolBio: Open: Home**. Choose **Open project sidebar** on Home if the sidebar is hidden. Expand a project to open its **Overview** or start a **New entry**. Link an inventory note from the overview or an entry with an Obsidian link like `[[My stock]]`. The note appears under **Stocks** in that project. Look under **Results** in the sample project to reopen the saved MSA, cloning overview or report.

The separate command **MolBio: New: Install pUC19 + sample notes** opens pUC19 on **Sequence** by default and can keep your last Workbench tab. Select **Map** to see the circular map. To reopen Welcome, run **MolBio: Help: Welcome screen**.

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

- Plan a multi-part assembly with **MolBio: Cloning: Golden Gate…** or **MolBio: Cloning: Gibson assembly…**. Switch to **Graphical** to reorder parts in **Board**, repair Golden Gate overhang mismatches, or copy the live Gibson overlap primer set; before saving, check selected source regions, junctions, and (for Golden Gate) internal recognition sites in the preview. If a source note changes, review the preview again.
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
