# Feature index

Browse MolBio workflows or follow the [Quick Start](quick-start.md) to create your first plasmid note.

Open the command palette with `Cmd/Ctrl+P` and search for the command name. If a command is hidden, open **Settings → MolBio → Layout**, click **Show** beside **Customize layout**, and turn on **Show all commands in the command palette** under **Ribbon and command palette**.

## Getting started

| Topic | Where |
| ----- | ----- |
| Create a plasmid note and link a stock | [Quick Start](quick-start.md) |
| Install MolBio and use common workflows | [User guide](user-guide.md) |
| Welcome screen and command palette | `Cmd/Ctrl+P` → **MolBio: Help: Welcome screen** |
| Keyboard shortcuts overlay | `Cmd/Ctrl+P` → **MolBio: Help: Keyboard shortcuts** |

## Hotkeys

Assign keys under **Settings → Hotkeys** and search for “MolBio”. You can also run **MolBio: Help: Keyboard shortcuts** and choose **Set hotkeys**.

## Sequence work

| Feature | Command |
| ------- | ------- |
| Start hub (paste DNA, length-only, FASTA, GenBank, accession, library) | **MolBio: New: Start with a sequence…** |
| Create from sequence (paste DNA → circular or linear map) | **MolBio: New: Paste DNA…** |
| Create length-only map (no sequence yet) | **MolBio: New: Length-only map…** |
| Plasmid from the sample library | **MolBio: New: Sample plasmid…** |
| Browse workflow tools by stage | **MolBio: Open: Workflow tools** |
| Import GenBank as plasmid note | **MolBio: Import: GenBank…** |
| Import FASTA as plasmid note | **MolBio: Import: FASTA…** |
| Add sequence into current plasmid note | **MolBio: Sequence: Add sequence…** |
| Import by NCBI accession or Addgene URL | **MolBio: Import: From NCBI or Addgene…** |
| Import Sanger trace (.ab1) | **MolBio: Import: Sanger trace (AB1)…** |
| Find / Replace with IUPAC | **MolBio: Sequence: Find and replace (IUPAC)…** |
| Reverse-complement whole sequence (in place) | **MolBio: Sequence: Reverse-complement whole plasmid** |
| Reverse-complement as a new copy | **MolBio: Sequence: Create whole-plasmid reverse-complement note** |
| Undo feature or sequence edits / redo | **MolBio: Sequence: Undo edit**, **MolBio: Sequence: Redo edit** |
| Sequence view (linear) | Add a `sequence` block to any note |
| Plasmid view (circular) | Add a `plasmid` block to any note |

## Annotation

| Feature | Command |
| ------- | ------- |
| Auto-annotate with the built-in feature library | **MolBio: Sequence: Auto-annotate…** |
| Manage custom feature signatures for auto-annotation | **MolBio: Library: Custom annotations** |
| Add a feature to the current plasmid | **MolBio: Sequence: Add feature…** |

## Cloning

| Feature | Command |
| ------- | ------- |
| Build a construct (Workbench Cloning tab) | **MolBio: Cloning: Build a construct** |
| Restriction digest (gel + fragment table) | **MolBio: Digest: Restriction digest…** |
| Linear restriction map | **MolBio: Visualize: Linear restriction map** |
| Simulate ligation (Step 3 **Graphical scheme & sequence**, **Flip insert**, and live sequence) | **MolBio: Cloning: Ligate digest fragments…** |
| Gibson + Golden Gate assembly (live **Stairs** / **Board** / **Map** editing, overhang repair, live Gibson overlap primers) | **MolBio: Cloning: Gibson assembly…** / **MolBio: Cloning: Golden Gate…** |
| Gateway BP/LR reaction | **MolBio: Cloning: Gateway BP/LR cloning…** |
| Simulate PCR | **MolBio: Cloning: PCR…** |
| Design primers for current plasmid | **MolBio: Cloning: Design primers…** |
| Site-directed mutagenesis | **MolBio: Cloning: Site-directed mutagenesis primers…** |
| CRISPR guides and PAMs (built-in scanner + local modules) | **MolBio: Analyze: Find CRISPR guides…** |
| Codon optimization | **MolBio: Analyze: Codon optimization…** |
| **[Cloning strategy canvas](strategy-canvas.md)** (form, inline preview, restore prompt, Reports column) | **MolBio: Cloning: Strategy canvas from plasmid** |
| Interactive cloning graph (stage-by-stage workflow view) | **MolBio: Visualize: Cloning graph** |
| Compare two plasmids | **MolBio: Analyze: Compare two plasmids…** |

Use the digest fragment table to select inputs for ligation or Gibson assembly. Open **Cloning → Graphical** on a saved construct note to inspect its diagram and linked sequence ([user guide](user-guide.md#review-and-edit-graphical-cloning-diagrams)).

## Analysis

| Feature | Command |
| ------- | ------- |
| Calculators for dsDNA, insert-to-vector ratios, dilutions, and oligo stocks | **MolBio: Analyze: Calculators** |
| ORF finder | **MolBio: Analyze: Find open reading frames (ORFs)** |
| Pairwise alignment (Needleman-Wunsch + Smith-Waterman) | **MolBio: Analyze: Pairwise alignment…** |
| Multiple-sequence alignment (MSA) | **MolBio: MSA: Align sequences…**, or **Align with… (MSA)** in a plasmid note, FASTA file or folder menu |
| Sanger read alignment builder | **MolBio: Analyze: Build Sanger MSA…** |
| Select reads for the builder | **MolBio: Analyze: Toggle Sanger read tray** |
| Compare saved MSA trees | **MolBio: Analyze: Compare MSA trees…** |
| Find feature across vault | **MolBio: Library: Find feature across vault…** |
| Look up protein structure for selected feature | **MolBio: Visualize: Protein structure** |
| BLAST search (NCBI; asks before sending unless you chose **Do not ask again**) | Right-click a sequence selection → **BLAST Search (in-plugin)** |

## Knowledge graph and Connections Center

The Connections Center shows a construct’s relationships to its sources, linked notebook entries, and saved results.

| Surface | Command |
| ------- | ------- |
| **[Connections Center](connections-center-guide.md)** | **MolBio: Visualize: Connections center** |
| Notebook knowledge graph | **MolBio: Visualize: Notebook knowledge graph** |
| Plasmid lineage / cloning lineage *(requires **Show all commands in the command palette**)* | **MolBio: Visualize: Cloning lineage (tree view)** |
| Construct dependencies | **MolBio: Visualize: Construct dependencies** |
| Sequence similarity graph | **MolBio: Visualize: Sequence similarity graph** |
| Codon-usage clustering | **MolBio: Analyze: Codon usage clusters** |
| Restriction × plasmid heatmap | **MolBio: Visualize: Restriction heatmap** |
| Protein-protein interaction network (STRING) | **MolBio: Visualize: Protein interaction network** |
| Gene Ontology DAG slice | **MolBio: Visualize: Gene Ontology relationships** |
| NCBI taxonomy tree | **MolBio: Visualize: NCBI taxonomy tree** |
| Operon / gene neighborhood | **MolBio: Visualize: Operon neighborhood** |
| Provenance timeline | **MolBio: Visualize: Provenance timeline** |

### MCP access

Use `molbio_connections_center_build` with a vault note path to retrieve its Connections Center graph. Use `molbio_notebook_connections_build` to combine graphs you supply. Use `molbio_find_conflicts` to find issues such as missing parent notes and broken inventory links. Use `molbio_graph_rag_lite` to retrieve notebook facts with citations. See the [MCP tool reference](../mcp-server/README.md).

### Connections section

Select a link in the plasmid view’s **Connections** section to open the associated note. The section links to parent records, inventory, primers, and protein notes when those links exist.

### Strategy Canvas

The Strategy Canvas dialog previews a canvas before saving it. The canvas can include source constructs, primers, and operation reports. See the [Strategy Canvas guide](strategy-canvas.md).

### Protein structures

The bundled 3D viewer loads when you first open a protein structure.

## Home, Notebook, and organization

| Feature | Command |
| ------- | ------- |
| Home (projects, recent notes, and libraries) | **MolBio: Open: Home** |
| Notebook (notes by type, reports, and history) | **MolBio: Library: Notebook** |
| Plasmid library | **MolBio: Library: Plasmid library** |
| Primer library | **MolBio: Library: Primer library** |
| New MolBio notebook entry | **MolBio: New: Notebook entry…** |
| Artifact inbox | **MolBio: Library: Artifact inbox** |
| Sync metadata for Dataview | **MolBio: Maintenance: Sync plasmid metadata** |
| Create or update starter Bases views | **MolBio: Notebook: Create starter Bases** |
| Copy activity from frontmatter and `MolBio/Provenance/` notes into each note's **MolBio activity** section *(requires **Show all commands in the command palette**)* | **MolBio: Maintenance: Move activity into notes** |
| Batch plasmid operations | **MolBio: Cloning: Batch plasmid operations…** |

Notebook search includes titles, aliases, indexed properties, and the first 65,536 characters of each note's text. Use Obsidian’s in-note search to find text past that limit.

## Review and diagnostics

| Feature | Command |
| ------- | ------- |
| [Conflict Dashboard](conflict-dashboard.md) for missing links, out-of-bounds features, duplicate names, and other conflicts | **MolBio: Maintenance: Conflict dashboard** |
| [Index Health Panel](index-health-panel.md) for index status, rebuild controls, and diagnostic JSON export | **MolBio: Maintenance: Index health** |

## Notebook records

Use these commands to create structured notes in MolBio's notebook schema. Materials and samples are inventory notes: register them with **Register new item** in **MolBio: Library: Inventory**.

For individual record commands, turn on **Show all commands in the command palette**. You can also open the Notebook’s **New…** menu or run **MolBio: New: Notebook entry…**.

| Record | Command |
| ------ | ------- |
| Article / citation | **MolBio: New: Article note…** |
| Project | **MolBio: New: Project record…** |
| Protocol | **MolBio: New: Protocol record…** |
| File / artifact | **MolBio: New: Artifact record…** |
| Material | **MolBio: Library: Inventory**, then **Register new item** |
| Sample | **MolBio: Library: Inventory**, then **Register new item** |
| Dataset | **MolBio: New: Dataset record…** |
| Result | **MolBio: New: Result record…** |
| ELN sync | **MolBio: New: ELN sync record…** |
| Import an article by DOI | **MolBio: Import: Article by DOI…** |
| Share a project package (RO-Crate) | **MolBio: Export: Share project package…** |

See the [notebook schema](notebook-schema.md).

## Inventory

Register tubes, strains, oligos, plasmid stocks, cell lines, and other materials as notes.

| Feature | Command |
| ------- | ------- |
| **[Inventory guide](inventory-guide.md)** | — |
| Browse vault inventory | **MolBio: Library: Inventory** |
| View registered items by freezer, shelf, and box | **MolBio: Visualize: Freezer map…** |
| Plan a plate from well CSV | **MolBio: Visualize: Plate map…** |
| Bulk import (CSV or XLSX) | **MolBio: Import: Inventory table (bulk)…** |
| Link a stock to a plasmid | Choose **Plasmid note** in Inventory |

Use the starter `Inventory.base` to browse inventory notes in Bases.

### Plasmid Library in Bases

The starter `Plasmid Library.base` shows plasmid cards with a map preview, name, length, topology, and feature count. Select a card to open its note.

## Export

| Feature | Command |
| ------- | ------- |
| Export current plasmid as GenBank | **MolBio: Export: Plasmid as GenBank** |
| Export current plasmid map as PNG | **MolBio: Export: Plasmid as PNG** |
| Export current plasmid map as SVG (vector) | **MolBio: Export: Plasmid as SVG** |
| Export feature table as CSV | **MolBio: Export: Feature table as CSV** |

Saved workflows can create operation reports and link them to the source notes. See the [notebook schema](notebook-schema.md).

## Customization and modules

| Feature | Command |
| ------- | ------- |
| Module Manager (local CLI adapters) | **MolBio: Settings: Module manager** |
| Setup prompt for your AI assistant | In Module Manager, choose **Set up with my AI** |

See [custom modules](custom-modules.md) for setup, adapter examples, and MCP approval.

## Integrations

| Integration | Doc |
| ----------- | --- |
| Connect an editor or other MCP client | [non-claude-mcp-guide.md](non-claude-mcp-guide.md) |
| Companion plugins (Templater, Tasks, Calendar/Daily Notes, Dataview, Bases, Style Settings, Smart Connections, Excalidraw, Pandoc, PDF++) | [companion-plugins.md](companion-plugins.md) |
| Templater (note templates) | [templater-integration.md](templater-integration.md) |
| Tasks + Calendar (next-action checkboxes, run-date backlinks) | [tasks-calendar-integration.md](tasks-calendar-integration.md) |
| Pandoc + Zotero (export packages → PDF / HTML / DOCX with citeproc) | [pandoc-zotero-integration.md](pandoc-zotero-integration.md) |
| Style Settings (theme controls) | [style-settings.md](style-settings.md) |
| Metadata and ELN powerups (schema registry, audit ledger, protocol runs, inventory transactions) | [metadata-eln-powerups.md](metadata-eln-powerups.md) |

The manual install archive includes the MCP server. See the [MCP server setup and tool reference](../mcp-server/README.md).

## Reference

| Topic | Where |
| ----- | ----- |
| Notebook schema and properties | [notebook-schema.md](notebook-schema.md) |
| Metadata and ELN powerups | [metadata-eln-powerups.md](metadata-eln-powerups.md) |
| Custom modules / local CLI adapters (security model, schema, examples) | [custom-modules.md](custom-modules.md) |
| Privacy | [PRIVACY.md](../PRIVACY.md) |
| Security | [SECURITY.md](../SECURITY.md) |

## Ribbon icons

Point to a ribbon icon to read its tooltip. Rows marked **Advanced** appear only when **Show advanced ribbon icons** is enabled under **Settings → MolBio → Layout → Customize layout** (**Ribbon and command palette**); reload Obsidian to apply changes.

| Icon | Tooltip | Action | Visibility |
| ---- | ------- | ------ | ---------- |
| House | MolBio: open Home | Open MolBio Home | Default |
| Microscope | MolBio: open workbench | Open the Molecular Workbench | Default |
| Library | MolBio: open plasmid library | Browse the plasmid library | Advanced |
| Notebook tabs | MolBio: open Notebook | Open the MolBio Notebook | Advanced |
| Blocks | MolBio: customize modules | Open Module Manager | Advanced |
| File-plus | MolBio: Start with a sequence | Start with a sequence (hub modal) | Default |
| Circle-help | MolBio: Help | Open Help and keyboard shortcuts | Default |
| Align-start-horizontal | MolBio: multiple-sequence alignment (MSA) | Open multiple-sequence alignment (MSA) | Default |
| Layout-grid | MolBio: all actions | Browse all MolBio actions | Default |
| Activity | MolBio: open index health panel | Open the Index Health Panel | Advanced |
