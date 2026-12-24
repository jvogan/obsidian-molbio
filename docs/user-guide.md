# MolBio user guide

MolBio stores plasmids, sequences, and research notebook entries in your Obsidian vault. Review saved notes and analysis results before using them.

## Install and first launch

MolBio runs on Obsidian desktop, version 1.12.7 or later. It does not run on Obsidian mobile. Install it in one of these ways:

- **Obsidian Community plugins.** Open [MolBio in the directory](https://community.obsidian.md/plugins/molbio) and select **Add to Obsidian**, or search for **MolBio** under **Settings → Community plugins → Browse**. If **Restricted mode** is on, turn it off. Select **Install**, then **Enable**.
- **Manual install.** Download `obsidian-molbio-0.1.8.zip` from the [MolBio releases page](https://github.com/jvogan/obsidian-molbio/releases), extract it, and copy its `molbio/` folder into `<vault>/.obsidian/plugins/` (if you plan to use `mcp-server/` later, keep it outside your vault). In Obsidian, open **Settings → Community plugins**. If **Restricted mode** is on, turn it off. Click **Reload plugins** (or restart Obsidian), enable **MolBio**, and close Settings.
- **AI agent install.** Copy the request in [Ask your AI agent](../README.md#ask-your-ai-agent) and paste it into your agent. The README gives exact steps to download `main.js`, `manifest.json`, and `styles.css` from the latest GitHub release, verify their SHA-256 hashes and byte sizes against the release checksums file, and copy them into `<vault>/.obsidian/plugins/molbio/`.
- **BRAT.** If you use the BRAT plugin, add `https://github.com/jvogan/obsidian-molbio` as a beta plugin, and select **Latest version** when BRAT asks for a version. BRAT installs `main.js`, `manifest.json`, and `styles.css` from that release. See [Install with BRAT](../README.md#install-with-brat).

You can also copy only `main.js`, `manifest.json`, and `styles.css` from the release into `<vault>/.obsidian/plugins/molbio/`. The 3D viewer is bundled in `main.js`. With only those three files installed, nothing downloads on startup. The first time you run a CRISPR off-target search or an Operon neighborhood fetch without a readable, verified local copy, MolBio downloads the needed file (`ecoli-k12.fmi`, `scerevisiae-s288c.fmi`, `lambda-phage.fmi`, or `ecoli-k12-starter.json`) from the matching GitHub release into `assets/` inside the plugin folder. MolBio checks each file's byte size and SHA-256 before keeping it.

The release zip includes those reference files and the optional MCP server, which requires Node.js 26 or later. To build from source, see [Build from source](../README.md#build-from-source).

MolBio opens plasmid notes in the Molecular Workbench. To follow headings and search results in plasmid notes instead, open **Settings → MolBio → Display** and turn on **Keep plasmid notes in Live Preview**. To open the Sequence view from a note, click the microscope icon (**Open in workbench**) in the note's header.

## First run

After you enable MolBio, close Settings. On the welcome screen, choose **Open Home** to see Home and the project sidebar together. **Close** leaves an open note in place. If the active tab is empty at startup, closing Welcome opens Home there. To reopen Welcome, run **MolBio: Help: Welcome screen**.

### Find your projects

Return to Home with the house icon on the ribbon, **Open MolBio Home** in an empty tab, or **MolBio: Open: Home**. To show the sidebar, choose **Open project sidebar** on Home or run **MolBio: Open: Project sidebar**.

Choose **New project** on Home or in the sidebar. In a fresh vault, Welcome also offers **New project**. Expand a project in the sidebar to open its **Overview** or choose **New entry** with that project already selected. Project notes open with **Properties** folded so the overview comes first. Expand **Properties** to see or edit the fields. The sidebar groups related notes under **Entries**. Choose a stock in **Linked materials** or link the stock note from an entry or the overview with `[[Stock A]]`. Its name appears under **Linked stocks**. Library counts include sample files. Inventory counts only registered stocks.

Look under **Results** for linked reports, saved alignments and canvases. In the sample project, you can reopen **Origin of Replication MSA**, **Cloning scheme** and **Digest report** here.

### Explore the samples

1. Choose **Explore samples** on Welcome or Home, **Samples** in the sidebar, or **MolBio: Open: Explore samples** in the command palette. Opening the guide creates no files.
2. Check the folder shown. Choose **Install samples** for a new set or **Add missing samples** to complete an older set. If the set is complete, go straight to **Open**.
3. Choose **Open** beside **pUC19 map** to see the circular map on the **Map** tab of the Molecular Workbench.

Return to the guide and choose **Open** beside any example. **Multiple sequence alignment (MSA)** opens a saved alignment. **Cloning scheme** opens an Obsidian Canvas linking the sample project, reference, notebook entry, and report. **Sample inventory** is a fictional table of links under **Entries**. It adds no stocks to Inventory.

New installations use `MolBio/Samples/` by default. The folder also includes pET-28a(+), pBR322, EGFP DNA and protein, and a primer library. MolBio skips the sample primer library if the vault already has a top-level `Primers.md`.

MolBio can reuse an older `MolBio Samples/` folder. It adds missing examples without replacing existing files. If a filename conflicts with your own notes, check the destination shown in the guide. Older project notes may lack links to the latest examples, so open them from **Explore samples**.

The separate command **MolBio: New: Install pUC19 + sample notes** installs the samples and opens pUC19 directly. The Workbench defaults to **Sequence** and can keep your current or saved tab. Run **MolBio: Library: Notebook** to browse the sample notes and reports.

## Calculators

Run **MolBio: Analyze: Calculators** for dsDNA ng/pmol/nM, insert-to-vector
molar ratios, dilution (C1V1 = C2V2), or unmodified ssDNA oligo stocks. Choose
units, enter values, and use **Copy** beside a result. Results display three
significant figures. Double-stranded DNA uses 660 g/mol per bp. Oligos use base composition
and 5′/3′ hydroxyl ends. **Use plasmid length** or **Use selected
length** fills a length only when clicked. Everything runs locally.

## Create or import a plasmid

Run **MolBio: New: Start with a sequence…**. Choose **Paste DNA → circular map** for a plasmid or **Paste DNA → linear map** for a fragment. To follow the steps with an example sequence, use the [quick start](quick-start.md).

### Bring in files from your device

| What you want in the vault | Where to start | What happens |
| --- | --- | --- |
| Sequence notes | **MolBio: Import: Sequence files from disk…**, or drop files on Home, Molecular Workbench, the plasmid panel, or the Library results | Select multiple FASTA, GenBank, SnapGene (.dna), trace, or sequence-table files. Trace files open for review. A sequence table lets you choose a worksheet, identify the header, and map the name, nucleotide sequence, and optional topology before creating notes. |
| An original file linked to an entry | **MolBio: New: Notebook entry…**, or **Attach file** in an open entry’s header | Choose or drop files under **Traces & files**, or paste copied files into the open entry. Review the staged list and save the entry to copy the original bytes to your vault. Cancel discards the selection. |
| Reusable annotations | **MolBio: Library: Custom annotations** | Import an annotation library JSON file or load a CSV, TSV, or XLSX table. Review the names, types, and sequences before saving annotations. |
| A plate map | **MolBio: Visualize: Plate map…** | Paste the table, choose a file, or drop it on the dialog. Select the worksheet, check the well assignments, and create the plate note. |
| Inventory notes | **MolBio: Import: Inventory table (bulk)…** | Drop or choose a file, or paste spreadsheet cells. Choose the worksheet and header, preview rows, and commit the valid inventory records. |

FASTA headers can specify `[topology=circular]` or `[topology=linear]`. MolBio preserves these values when you export and reimport a whole plasmid as FASTA. GenBank import preserves supported annotations, topology, and source context.

### Joined GenBank annotations

GenBank import stores supported local disjoint joins as read-only multipart annotations. MolBio preserves the order and strand of each part. Maps show each part and the feature list groups them into one annotation. Open the grouped annotation to inspect it, copy its spliced DNA as FASTA, or translate a supported CDS.

MolBio keeps the original GenBank text in the import archive, including unsupported joins. Export the current record to include active joins, or export the original import to recover the imported text. Review the export disclosure for any joins kept only in the archive.

- A sequence edit outside a joined annotation’s full span keeps the annotation and shifts its parts when coordinates change.
- An edit inside the span, including a gap between parts, removes that annotation from the current note. MolBio names the removed annotation in the preview and keeps the original in the import archive.
- MolBio blocks rotation, reverse complement, annotated fragment creation, ligation, Gibson, Gateway, Golden Gate, site-directed mutagenesis, and codon-optimized note creation on multipart sources.
- Digest analysis, PCR, selection exports, feature CSV, and protein consequence analysis are available. PCR, selection exports, feature CSV, and protein consequence analysis disclose omitted joins.

An outside edit to the sequence, topology, or join data can make a collection inactive. The same transform restrictions apply to inactive records. To remove the annotations from the current note, delete its `multipart:` field and keep the original-import archive.

## Review and edit graphical cloning diagrams

Golden Gate and Gibson assembly dialogs include a synced **Graphical** view (**Stairs**, **Board**, **Map**, and a linked **Sequence** drawer) where edits update your draft parts, overhangs, orientation, primers, and predicted DNA sequence as you edit; restriction ligation adds Step 3 **Graphical scheme & sequence** to inspect junctions and flip the insert.

### Edit live in cloning workflows

- **Golden Gate (`Strip | Graphical`):** Drag cards in **Board** (or use **Earlier** / **Later** / Alt+arrow) to reorder assembly parts, flip strands, edit 5′ and 3′ overhangs in the inspector, repair mismatches with **Match →**, **Match ←**, or **Auto-link**, and inspect the live assembled **Sequence**.
- **Gibson assembly (`List | Graphical`):** Drag cards to reorder fragments, flip strands, edit start and end ranges or choose **Pick feature / region…**, adjust overlap length or target Tm inline, copy the live **Gibson primer set** (with highlighted 5′ homology tails, FASTA, and IDT CSV), and inspect the live assembled **Sequence**.
- **Restriction ligation (Step 3 `Graphical scheme & sequence`):** Inspect sticky, blunt, or hybrid junctions, click **Flip insert** to invert the insert and recompute junctions, and jump between backbone or insert coordinates in the ligated sequence.

### Review a saved diagram

Open **Cloning → Graphical** on a saved note to review its recorded construct. **Stairs** shows the saved order, **Board** lets you rearrange cards for comparison, and **Map** shows a circular ring for circular plasmids or an open 5′→3′ layout for linear sequences. Select an item or junction to see its details.

On a saved note, moving cards changes only the layout; **Reset layout** restores the original card order.

- Open **Sequence** to follow the selection between the diagram and the saved text. **Go to** counts from 1, and clicking overlapping features selects the narrower nested feature first.
- Choose **Expand** for more room. Use **Restore** or **Esc** to return. The zoom buttons, slider and Ctrl-scroll change the scale.
- **Link to entry…** adds a link to a notebook entry. A private source requires a private entry.
- **New sequence copy…** shows the destination before saving. The copy keeps the saved sequence, features and diagram details. It links back to the original and records its vault path and revision. Private sources produce private copies.

## Run construct workflows

Run **MolBio: Digest: Restriction digest…** on a sequence-backed plasmid. Select individual enzymes or a saved enzyme set. Use the gel and fragment table to inspect the result.

**MolBio: Cloning: PCR…** takes a template plasmid and a forward and reverse primer. Review the product before saving it. Primer design defaults to 60 ±3 °C, 18–27 nt, and 20–80% GC. See the [primer design defaults](primer-design-defaults.md).

**MolBio: Cloning: Gateway BP/LR cloning…** shows the selected sources, site checks, and warnings before you save a product. Generated notes link to their sources through provenance.

### Edit across the origin

On a circular plasmid, a selection can span position 1. MolBio moves annotations with the corresponding bases when you edit that selection. When an edit removes base 1, a notice identifies the new origin. Undo restores the prior plasmid block and annotations.

### Align sequences (MSA)

Run **MolBio: MSA: Align sequences…** from the command
palette, or choose **Align with… (MSA)** from a plasmid note, FASTA file, or
folder menu.

- **Open existing alignment…** keeps an existing alignment's columns. Use the button to
  choose one aligned FASTA, Clustal (including MUSCLE and Kalign headers), or
  Stockholm file, or drop the file on the button. For a file already in the
  vault, run **MolBio: Analyze: Open vault alignment…** from the command palette
  or choose **Open alignment** from its file menu.
- Choose **Import sequences…** to load sequences for alignment. Each FASTA record
  becomes a row named from its header. To realign a Clustal or aligned FASTA file,
  import it through the same control.
- Use **Reference** to choose a reference row. If a result is already open, changing
  the reference runs the alignment again.
- **Region** takes an inclusive start and end, 1-based. On a circular plasmid, a
  start greater than the end wraps the origin. A linear template refuses a
  wrapping region and names the ascending range to enter.
- Use **Strand** to choose **Auto**, **As supplied**, or **Reverse complement** for each DNA row. **Auto** compares shared sequence segments in both orientations.
- **Translate** shows the +1 to +3 and −1 to −3 reading frames for each row.
- Identity leaves out any column where a row has an ambiguous base, and the
  identity line counts those columns. An N by itself is neither a match nor a
  substitution. In a saved alignment, orange marks show where definite calls
  disagree at an ambiguous reference or consensus position. Use **Next
  difference** to visit these columns along with substitutions and gaps.
- The table reports **Subs** (substitutions against the reference) and
  **Gap nt** (residues in gaps) in separate columns.
- **Export .aln** saves Clustal format, and **Export aligned FASTA** saves aligned
  FASTA. You can change the file's folder and name. **Save report** creates a
  Notebook note. **Export PDF** saves a PDF report.
- **Find sequence** ignores spaces and crosses alignment gaps. Type `-` or `.`
  to match a gap. Ambiguity letters such as `N` match themselves. For DNA,
  `T` and `U` are equivalent. Select **Both strands** to include reverse matches.
- Import guide trees in plain Newick. Use an unannotated export if it preserves the tree information you need.

### Select part of a saved alignment

Drag across the letters in one row. Its name and the selected range appear
directly below the grid. **Copy as FASTA** uses just that row. To keep the
range and include every sequence, choose **All rows**. You can also start a
drag on the **Column ruler** above the letters. Press **Esc** in the grid to
clear the selection.

Drag the middle of the shaded window in the overview to scroll the letters.
Drag either grip inward to zoom in or outward to see more columns. The
other edge stays in place until the window reaches an end. Press **Esc**
while resizing to undo the zoom. Click elsewhere on the overview to jump.
Scrolling the letters moves the window too. **Viewing** shows which
columns are on screen. A thin mark along the top of the overview tracks
your selection, even when it is off screen. Choose **Back to selection**
to return to it.

Use **−** and **+** to zoom the alignment. Click the percentage to reset to
the configured text size. With the grid or overview focused, you can also
press `-`, `+` or `0`. Pinch or Ctrl-scroll over the letters to zoom at the
pointer. On the overview, scroll up or down or pinch to zoom the current
region. The shaded window shrinks or grows with the number of visible
columns. Scroll sideways or Shift-scroll to move along the alignment.

In a saved DNA alignment, **Show translation** puts the frame under the
selected row. Drag a new range in any row, including **Consensus**, and
the displayed frames follow. A letter sits over the middle base of its
codon. The frame is numbered from the whole row, so partial codons at
either edge are blank.

Click a letter to highlight its three bases, or drag across several letters
in one frame. Gaps stay unmarked. Shift-click or use Shift with the left
and right arrow keys to extend the highlight. **Copy text (4)** copies
the four highlighted symbols from left to right. **Linked columns** shows
where they came from. **Copy FASTA (292–315)** copies the original selection
with its row header.
Esc clears the letter highlight first.

Use **Translation** to change frames. **Show full row** removes the range limit
until you select another range. Choosing **All rows** or clearing a range
turns off the preview.

### Keep translations and add features in a saved DNA alignment

Choose **Pin translation** to keep a frame when you change the selection or
reopen the alignment. With **all** selected, you can pin every frame that
has a complete codon. Click a pinned frame's label to jump to its letters.
Use **×** to unpin it. **Display** lets you hide or show **Features** and
**Pinned translations** independently without deleting them.

A row linked to a verified plasmid note shares its pinned translations with
the Workbench. Consensus and rows without a verified source keep their pins
on this device, scoped to the saved report and alignment.

To annotate a linked row, drag across its bases and choose **Add feature**.
Check the source note, base numbers and strand in the editor before saving.
MolBio accounts for gaps and reverse complements. Saving updates the source
note and the feature track together. Click a feature to select its span.
If the source DNA changes or the match is ambiguous, the alignment stays
readable and feature editing is unavailable for that row.

### Compare trees

Run **MolBio: Analyze: Compare MSA trees…**. Choose a saved tree or use **Open file** to select a plain Newick file for either side. **Compare trees** compares leaf names, rooted clades, and branch lengths. Use the same leaf names and rooting when comparing clades.

### Review Sanger traces

Run **MolBio: Import: Sanger trace (AB1)…**. Choose or drop one `.ab1` or `.abi`
file, or use **Open from vault**. Import keeps the original trace and links it
from a trace note. **Copy FASTQ** copies base calls and quality scores. Turn on
**Quality trim** to copy the retained span. Chromatograms and peak positions stay
in the original trace file.

To align several Sanger reads, run **MolBio: Analyze: Build Sanger MSA…**. Choose
or drop AB1 or ABI traces, nucleotide FASTA (`.fasta`, `.fa`, `.fas`, `.fna`),
`.seq`, or GenBank (`.gb`, `.gbk`, `.genbank`). Sequence-only files can contribute
rows. Use AB1 or ABI files for measured chromatograms.

**Ambiguous placement** means the trace cannot distinguish competing locations or strands. Check the competing coordinates in the read details. Flipping or dragging a read cannot establish its position. Trimming keeps the raw call count for coverage. A unique match of the untrimmed trace can support a shorter retained match.

Verification requires at least 20 measured Q20 aligned bases, even for a shorter reviewed span. On circular references a span such as `32..11` continues through the origin. Each physical trace counts once. A damaged trace or a trace used as its own reference supplies no evidence. Consensus-only alignments and synthesized templates have no independent reference verdict.

Each alignment block keeps its own saved review. Selecting a named feature ties the review to that feature. Moving the feature invalidates the review even if the DNA stays the same. Choose **Custom span** to review fixed coordinates independently of annotations.

Separate alignment blocks can record reviews of different spans for the same trace. A read needs independent measured calls inside the reviewed span to contribute, and hidden, weak, unaligned, ambiguous, or duplicate rows cannot earn a pass for the alignment. See [Trust outputs](#trust-outputs).

Markdown and PDF reports check the saved review against the current alignment and source files. If a trace has changed or disappeared, review the evidence again before relying on the result. Consensus FASTA and PDF sequences include supported insertions, omit supported deletions and use N for uncovered positions. PNG and SVG snapshots keep reference coordinates and mark insertions with a plus sign.

## Trust outputs

Open **MolBio: Library: Notebook**, then **More → History**, or expand the **MolBio activity** section at the end of a note. Check the action, time, source note, actor, and warnings before using the result.

To start a Sanger review, run **MolBio: Analyze: Build Sanger MSA…** to add your reads and choose a vault plasmid or sequence as the reference, then open the created Sanger alignment note. Use **Reference & reads…** in the alignment header if you need to change the reference or reads later, and click the header review button (**Save review**, or **Review evidence** while measured Q20 coverage is still insufficient) to inspect differences. A Sanger review defaults to a uniquely named insert feature or the whole reference, and lets you select any annotated feature or a custom interval. The review lists differences inside and outside that interval. Choose **Accept** for an intended change. A rejected or undecided difference inside the interval keeps the verdict at **Differences found**. **Read error** is available when measured Q20 reads meet the reference-evidence check. Use **Review again** to revise decisions or **Record verdict** when a saved review has no verdict.

**MolBio: Open: Home** shows projects and recent notes. **MolBio: Library: Notebook** organizes notes by type and shows reports and history. Use **Search Notebook** to search titles, aliases, attachments, and note text.

Plasmid search includes filenames, construct names, aliases, and IDs. Primer sequence searches match both orientations. The YAML `primers:` list stores primer records. An empty fenced `molbio-primers` block displays a sortable table. If the block is missing, choose **Add table view** in the primer library.

Inventory checks barcode and well uniqueness before saving. See the [inventory guide](inventory-guide.md).

## Edit, archive, and recover notes

- Open a project, experiment, or entry from **MolBio: Library: Notebook** and
  edit the Markdown or Properties in Obsidian. To mark it archived in place,
  set the `molbio-status` property to `archived` (or change the default `status`
  property from `draft` to `archived`; `molbio-status` takes precedence over
  `status`, and `molbio-review-status: needs-review` overrides `archived` in
  project entry cards and — unless overridden by `molbio-node-state`,
  `curation-status`/`molbio-curation-status`, `failed`/`error` status, or
  `molbio-has-sequence: false` — maps to `review` in graph views; see
  [notebook schema](notebook-schema.md)). Use the note's privacy controls
  to change what can be included in a MolBio share or projection.
- For an ordinary note you intend to remove, review its backlinks first, then
  choose **Delete file** from the open note's **More options** menu. Choose a
  trash option under **Settings → Files and links → Deleted files** for
  recoverable deletion. [Obsidian settings](https://obsidian.md/help/settings)
- For a stock you manage yourself, open **Inventory → Update** to edit its
  fields. Choose **Dispose** when you want to record disposal of the remaining
  material and archive the stock. The stock note and **Lot history** are kept.
  In a team vault, make stock changes through the hub's reviewed requests.
  The hub shows decisions under **Team inventory → Requests → History**.
  [Team inventory workflow](team-inventory-workflow.md)
- To recover earlier note text, use **File recovery → Snapshots** on the
  device that made the snapshot. For Obsidian Sync, use **Open version history**
  on the file or **Settings → Sync → Deleted files**. Keep a versioned vault
  backup for recovery across devices and sync services.
  [File recovery](https://obsidian.md/help/plugins/file-recovery) · [Sync version history](https://obsidian.md/help/sync/version-history)

## Export results

Use the Workbench **Export** menu to save PNG map images, GenBank, FASTA, SnapGene (.dna), and feature-table CSV files, or run **MolBio: Export: Plasmid as SVG** for a vector map. **Export .aln** and **Export aligned FASTA** save alignments to the vault. Save the corresponding report when you need a record of a digest or analysis. Check exports for private sequences, annotations, vault paths, and provenance before sharing.

Lineage and notebook Canvas exports and the notebook index CSV go into the exports folder as new files. A copy that an earlier version saved at the vault root stays there, and links to it keep working.

## Share a note with a colleague

1. Open a project, experiment, or research note.
2. Run **MolBio: Export: Share project package…**.
3. Under **Privacy review**, choose **Include** or **Withhold** for each match. Read **Written content preview** to check what the package contains.
4. Click **Write package**. MolBio writes the package and a checksum manifest under `MolBio/Exports/`, or under `MolBio Exports/` in a vault that already has that folder.

MolBio excludes notes marked private. The text check can miss paraphrases and text hidden in markup. MolBio can copy AB1 trace files into the package, and the privacy check does not compare their base calls. Review the files before sending the package. See the [privacy policy](../PRIVACY.md).

## Local tools and MCP

For a local alignment backend, open **MolBio: Settings: Module manager** and choose **Available → Align sequences**. Copy a supported install command and run it in your terminal, then use **Find `<program>`** (for example, **Find Clustal Omega**) or **Choose file…** to locate the executable. Run the sample test and turn on the module. The aligner appears in **MolBio: MSA: Align sequences…**. See [custom modules](custom-modules.md) for supported platforms, configuration, and approval.

The HTTP bridge is off by default and listens on `127.0.0.1` when enabled. Each start issues a bearer token. Under **Settings → MolBio → Advanced** (click **Show** beside **Advanced settings**), open **HTTP bridge** and turn on **Enable HTTP bridge** for reads and **Allow write access via HTTP bridge** if the client needs to save changes. Enable **Allow local module runs via HTTP bridge** for approved module runs. A command you approve runs with your operating system permissions for file and network access. On Windows, Node's mode and owner checks do not validate ACLs, so MolBio cannot verify who can read the bridge token file. The bridge and Team inventory are unsupported in a shared or untrusted multi-user Windows installation.

To connect an MCP client, use the `mcp-server` folder from the manual install zip. Run `npm ci` in that folder and configure your client to run `molbio-mcp.js` with Node.js. See the [MCP server setup](../mcp-server/README.md) and the [client guide](non-claude-mcp-guide.md).

Team memory writes selected notes as Markdown pages into a folder you choose. See [team memory](team-memory-gbrain-notion.md).

## Report a problem

For a public issue, include the MolBio and Obsidian versions, operating system, installation method, and steps to reproduce the problem. Remove private paths, sequences, and credentials from screenshots and console excerpts. See [support and issue reporting](../README.md#support-and-contributing) and [security reporting](../SECURITY.md).

## Remove samples or uninstall

MolBio keeps the files it makes in `MolBio/Samples/`, `MolBio/Reports/`, `MolBio/Exports/`, and `MolBio/Research/`. Earlier versions used top-level folders such as `MolBio Samples/`. A vault that has one keeps using it for that kind of file, and MolBio moves nothing.

To remove the examples, review the folder shown in **Explore samples** and delete only the sample files you no longer need. Reports you saved while trying the samples are in the reports folder, or in the report folder you set in settings. To uninstall MolBio, disable it under **Settings → Community plugins** and remove the `molbio` plugin folder.

## Troubleshooting

- **MolBio does not appear in Obsidian.** For a manual install, check that `main.js`, `manifest.json`, and `styles.css` are in `<vault>/.obsidian/plugins/molbio/`. Restart Obsidian and enable MolBio.
- **The MCP server cannot connect.** Check that the HTTP bridge is enabled and the client uses the configured port. See [bridge authentication](../mcp-server/README.md#bridge-authentication).
- **A module probe fails.** In Module Manager, check the executable path, arguments, timeout, and error output.
- **A Windows save reports that the file is busy.** Close the file in the app using it or wait for sync to finish. Reopen the note and review your edit before retrying.
- **An online lookup fails.** NCBI, Addgene, UniProt, AlphaFold DB, and RCSB PDB lookups depend on external services. Retry when the service is reachable or use a local file when the workflow accepts one.
