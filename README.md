<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/logo/molbio-logo-dark.png">
    <img src="docs/images/logo/molbio-logo-light.png" alt="MolBio" width="360">
  </picture>
</h1>

<p align="center">
  <img src="docs/images/logo/readme-banner.jpg" alt="Banner reading MolBio for Obsidian, your open molecular biology suite, human and agent workbench. An illustration shows a circular plasmid map, a phylogenetic tree, a gene diagram, and linked notes above a researcher and a robot assistant who work at one shared screen." width="830">
</p>

MolBio is an open-source [Obsidian](https://obsidian.md) plugin (MIT License) for bench biologists and researchers who work with DNA constructs and keep a lab notebook. It stores plasmids, sequences, primers, digests, cloning plans, alignments, and lab records as plain Markdown notes in your Obsidian vault (a folder on your computer). Traces and images stay beside those notes as ordinary files.

Because each note is plain text with documented properties, your records stay readable without MolBio, and your AI agents can read the same files with no export step. Core features run locally on Obsidian desktop (version 1.11.4 or later) with no telemetry, no account required, and no network traffic until you start an action.

**Status: alpha.** Version 0.1.0 is the first public release and has not had wide use yet. Expect rough edges; commands and settings can change between versions. Your records stay plain Markdown notes, so they stay readable whatever changes. Back up your vault before you use MolBio for real lab records, and please report problems in [GitHub issues](https://github.com/jvogan/obsidian-molbio/issues).

**Start here:** [Install MolBio](#install) · [Quick start](#quick-start) · [What you can do](#what-you-can-do) · [Working with AI agents](#working-with-ai-agents)

## Install

MolBio runs on Obsidian desktop, version 1.11.4 or later. It does not run on Obsidian mobile. Install it with your AI agent, from Obsidian Community plugins (after MolBio is listed), or from a GitHub release.

### Ask your AI agent

If you use an AI agent (such as Claude Code, Codex, or Gemini CLI), replace `/path/to/your/vault` with the folder path of your Obsidian vault and paste this request into your agent:

```text
Install the MolBio Obsidian plugin from https://github.com/jvogan/obsidian-molbio
into my Obsidian vault at /path/to/your/vault. Follow the agent install steps in
its README.
```

After your agent copies the files, open **Settings → Community plugins** in Obsidian. If **Restricted mode** is on, turn it off. Click **Reload plugins** (or restart Obsidian), and enable **MolBio**. On first start, MolBio opens a welcome screen where you can install pUC19 and sample notes.

#### Steps for your AI agent

If you are an AI agent installing MolBio from the latest GitHub release, follow these steps in sequence:

1. Confirm the user's vault folder. An Obsidian vault is a folder that contains a `.obsidian/` subfolder. If the given path does not contain `.obsidian/`, ask the user for the vault path and stop.
2. Download `https://github.com/jvogan/obsidian-molbio/releases/latest/download/manifest.json` (following HTTP redirects) to a temporary folder outside the vault and read its `version` string (for example, `0.1.0`). Release tags use bare version numbers with no `v` prefix.
3. Replace `<version>` with that version string and download four files from `https://github.com/jvogan/obsidian-molbio/releases/download/<version>/` (following HTTP redirects) into the same temporary folder: `main.js`, `manifest.json`, `styles.css`, and `obsidian-molbio-<version>-checksums.txt`.
4. Check `main.js`, `manifest.json`, and `styles.css` against `obsidian-molbio-<version>-checksums.txt`:
   1. Ignore blank lines and lines starting with `#`. Each remaining line has three fields separated by two spaces: `<64-hex SHA-256>  <path>  <bytes>`. Use the three lines whose `<path>` is `main.js`, `manifest.json`, or `styles.css`, and ignore the lines for other release files. Do not pass the checksums file straight to `sha256sum -c`, because it includes the byte-size column.
   2. Compute each file's SHA-256 hash and byte size and compare both against its matching line.
   3. If any of the three files is missing from the checksums file, or if any hash or byte size does not match, stop without changing the vault.
5. If `<vault>/.obsidian/plugins/molbio/` does not exist, create it. Copy the checked `main.js`, `manifest.json`, and `styles.css` files into it, and then remove the temporary folder.
6. Change nothing else in the vault. Do not edit `.obsidian/community-plugins.json` or any other Obsidian settings file.
7. Tell the user to open **Settings → Community plugins** in Obsidian, turn off **Restricted mode** first if it is on, click **Reload plugins** (or restart Obsidian), and enable **MolBio**. If the user also wants you to read or work with their vault through MolBio, point them to [Working with AI agents](#working-with-ai-agents).

### From Obsidian Community plugins

After MolBio is listed in Obsidian Community plugins, install it with these steps:

1. In Obsidian, open **Settings → Community plugins**. If **Restricted mode** is on, turn it off.
2. Select **Browse** and search for **MolBio**.
3. Select **Install**, and then select **Enable**.

### Manual install

To install manually (or to get an offline copy of the reference data and the optional [MCP server](#working-with-ai-agents)), use the release zip:

1. Download `obsidian-molbio-0.1.0.zip` from the [MolBio releases page](https://github.com/jvogan/obsidian-molbio/releases).
2. Extract the zip file. It contains two folders: `molbio/` (the plugin, licenses, CRISPR reference indexes, and *E. coli* regulatory data) and `mcp-server/` (the optional MCP server).
3. Copy the `molbio/` folder into `<vault>/.obsidian/plugins/` (the `.obsidian` folder is hidden in Finder and File Explorer by default). If you plan to use `mcp-server/` later, keep it outside your vault.
4. In Obsidian, open **Settings → Community plugins**. If **Restricted mode** is on, turn it off. Click **Reload plugins** (or restart Obsidian), and enable **MolBio**.

You can also copy only `main.js`, `manifest.json`, and `styles.css` from the release into `<vault>/.obsidian/plugins/molbio/`. With those three files alone (as with agent and Community plugins installs), nothing downloads on startup. The first time you run a CRISPR off-target search or an Operon neighborhood fetch without a readable, verified local copy, MolBio downloads the needed file (`ecoli-k12.fmi`, `scerevisiae-s288c.fmi`, `lambda-phage.fmi`, or `ecoli-k12-starter.json`) from the matching GitHub release into `assets/` inside the plugin folder. MolBio checks each file's byte size and SHA-256 before keeping it.

## Quick start

When MolBio starts for the first time, it opens a welcome screen. To try MolBio on sample data, select **Install pUC19 + sample notes** (or run **MolBio: New: Install pUC19 + sample notes** from the command palette). That command creates a `MolBio Samples/` folder with pUC19, pET-28a(+), pBR322, an EGFP coding sequence and protein, a primer library, a project note, two alignments, a digest report, and an experiment notebook entry.

MolBio writes sample notes only when you ask for them from the welcome screen, from Home, or from the command palette. To reopen the welcome screen later, run **MolBio: Help: Welcome screen**.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/diagrams/typical-workflow-dark.svg">
  <img src="docs/images/diagrams/typical-workflow-light.svg" alt="Five steps, each a command in the command palette: start with a sequence, auto-annotate, design primers, digest and assemble, then record the work in the notebook. Every result is a note in your vault." width="860">
</picture>

To run a first session on your own sequence, open the command palette (`Cmd/Ctrl+P`) and run these commands in sequence:

1. To create a plasmid note, run **MolBio: New: Start with a sequence…**, and paste DNA, import a FASTA or GenBank file, or enter an accession.
2. With the new plasmid note open, to label known features, run **MolBio: Sequence: Auto-annotate…**.
3. To design primers or simulate a digest, run **MolBio: Cloning: Design primers…**, or run **MolBio: Digest: Restriction digest…** and click **Save digest result**.
4. To record the experiment, run **MolBio: New: Notebook entry…**. To find the saved entry, run **MolBio: Library: Notebook**.

<img src="docs/images/screenshots/home.png" alt="MolBio Home with the start actions New entry, Start with a sequence, Import sequence files, Build a construct, Restriction digest, Design primers, PCR and More tools, followed by Continue, Projects and Browse libraries." width="560">

To write a map by hand, add a `plasmid` code block to any note:

````markdown
```plasmid
name: my-plasmid
length: 4000
topology: circular
features:
  - { name: GFP, start: 100, end: 820, strand: 1, type: CDS }
  - { name: AmpR, start: 1500, end: 2360, strand: -1, type: CDS }
  - { name: ori, start: 3000, end: 3600, strand: 1, type: rep_origin }
```
````

For a hands-on walkthrough with a 720 bp EGFP sequence (covering annotation, an AluI digest, inventory stock registration, and linked records in Connections Center), continue with [docs/quick-start.md](docs/quick-start.md). For a full workflow reference, see [docs/user-guide.md](docs/user-guide.md).

## What you can do

### Plasmids and sequences

A `plasmid` code block in any note renders an interactive map in Reading view and Live Preview: circular for circular plasmids, linear for linear fragments. The Molecular Workbench (**MolBio: Open: Molecular workbench**, or the microscope icon in the ribbon) shows the sequence, the map, and the properties of the selected feature side by side.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/screenshots/workbench-map-dark.png">
  <img src="docs/images/screenshots/workbench-map-light.png" alt="The Molecular Workbench on the Map tab: a circular map of the pET-28a(+) plasmid with restriction sites and feature labels, and a properties panel listing unique cutters and features." width="830">
</picture>

*The Map tab, showing pET-28a(+) with its unique restriction sites and features.*

<img src="docs/images/screenshots/workbench-sequence.png" alt="The Molecular Workbench on the Sequence tab: pUC19 bases with feature tracks and cut sites, the circular map, and the properties panel." width="830">

*The Sequence tab, showing pUC19 with its feature tracks and cut sites.*

Use the Sequence view for four main tasks:

- Display the complement strand, a six-frame translation, restriction sites, open reading frames, a GC track, and primer binding sites.
- Search sequences with IUPAC codes or regular expressions.
- Select bases to create a feature or a primer from the selection.
- Annotate a sequence against a built-in feature library (fluorescent proteins, tags, promoters, selection markers, and origins) plus your own custom features.

MolBio imports GenBank, FASTA, SnapGene (.dna), and AB1 files, fetches records by accession from NCBI, and imports plasmids from Addgene (**MolBio: Import: From NCBI or Addgene…**). It exports GenBank, FASTA, map images (PNG and SVG), feature tables (CSV), and, experimentally, SnapGene (.dna).

### Digests, cloning, and primers

**MolBio: Digest: Restriction digest…** scans a construct with 212 built-in restriction enzymes plus any custom enzymes you add, lists the fragments, and draws a simulated gel. Saved enzyme sets keep your usual combinations ready.

<img src="docs/images/screenshots/digest-report.png" alt="A saved restriction digest report: enzymes, a fragment table, and a simulated gel." width="560">

*A digest saved as a note, with its fragment table and gel.*

These commands plan the next cloning or primer step from a digest or a sequence:

| Task | Command |
| --- | --- |
| Ligate digest fragments | **MolBio: Cloning: Ligate digest fragments…** |
| Plan a Gibson assembly | **MolBio: Cloning: Gibson assembly…** |
| Plan a Golden Gate assembly | **MolBio: Cloning: Golden Gate…** |
| Simulate Gateway BP and LR reactions | **MolBio: Cloning: Gateway BP/LR cloning…** |
| Simulate a PCR | **MolBio: Cloning: PCR…** |
| Design site-directed mutagenesis primers | **MolBio: Cloning: Site-directed mutagenesis primers…** |
| Design primers | **MolBio: Cloning: Design primers…** |

Primer design uses nearest-neighbor melting temperatures and checks hairpins and dimers. **Save to library** (in **Design primers**) and **Save primer pair to library** (in **PCR**) store the primers you choose in a primer library Markdown note.

### Alignments and Sanger traces

**MolBio: Analyze: Pairwise alignment…** aligns two sequences. **MolBio: MSA: Align sequences…** aligns 2 to 50 sequences with the built-in aligner (up to 20,000 bases each and 100,000 bases total) and draws a guide tree and sequence logo. You can also run a local aligner that you configure (see [Optional external tools](#optional-external-tools)).

**MolBio: Import: Sanger trace (AB1)…** opens a chromatogram, shades low-quality bases, aligns the read to a reference, and copies a trimmed read to the clipboard as FASTQ.

### Notebook, inventory, and sharing

**MolBio: Library: Notebook** opens a searchable table of your plasmids, proteins, primers, imports, reports, and recent work. It flags notes that lack a sequence, a source, or a verification.

Notebook entries, projects, protocols, articles, datasets, and results are ordinary notes with properties, so Obsidian search, links, Bases, and the Dataview plugin work on them. Operations such as digests save report notes that link to their sources and record what ran. [docs/notebook-schema.md](docs/notebook-schema.md) lists the note properties.

<img src="docs/images/screenshots/notebook.png" alt="The MolBio Notebook: a searchable table of plasmids, proteins, primers, projects, and reports with status and actions." width="830">

Inventory records (such as tubes, strains, oligos, plasmid stocks, cell lines, and antibodies) are notes too. Each record can store a freezer, shelf, box, and well location. A freezer map shows located stock, and a plate map lays out wells from a plate layout that you enter or import. Multiple computers can share one inventory through a synced vault folder. See [docs/inventory-guide.md](docs/inventory-guide.md) and [docs/team-inventory-workflow.md](docs/team-inventory-workflow.md).

**MolBio: Export: Share project package…** copies linked notes and sequence files into a new folder. Before writing the files, it compares outgoing text against notes you marked private. You choose whether to include or withhold each text match in the review list, and MolBio automatically withholds matches such as private DNA. [PRIVACY.md](PRIVACY.md) lists what the check catches and what it misses.

### Proteins and structure

MolBio translates features, looks up proteins in UniProt, and fetches predicted structures from AlphaFold DB and experimental structures from RCSB PDB. **MolBio: Visualize: Protein structure** opens those structures in a built-in 3D viewer.

### Also included

- **CRISPR guide finder** (**MolBio: Analyze: Find CRISPR guides…**): Run a local guide search offline, or scan off-targets against *E. coli* K-12, *S. cerevisiae* S288C, and lambda phage reference indexes. When no readable, verified local copy is in the plugin folder, MolBio downloads the needed index from the GitHub release and checks its size and SHA-256. With GuideScan2 installed, score guides against a human or mouse genome index that you supply.
- **Calculators** (**MolBio: Analyze: Calculators**): Compute dsDNA amounts, insert-to-vector ratios, dilutions, and oligo stocks locally.
- **Codon optimization** (**MolBio: Analyze: Codon optimization…**): Optimize coding sequences with *E. coli*, yeast, human, mouse, and *Drosophila* usage tables.
- **BLAST search**: Run NCBI BLAST from the Sequence view, or enable an optional local module to search a BLAST+ database on your computer.
- **Operon viewer** (**MolBio: Visualize: Operon neighborhood**): Fetch gene-neighborhood features from NCBI and draw them with SBOL Visual glyphs.
- **Vault graphs** (**MolBio: Visualize: Connections center**): Inspect lineage, construction, notebook, similarity, and provenance lenses for the open construct.
- **Companion plugins**: Use Templater templates, Tasks checkboxes, daily-note links, Bases views, Dataview fields, and Style Settings. See [docs/companion-plugins.md](docs/companion-plugins.md).

[docs/feature-index.md](docs/feature-index.md) lists every workflow and the command that opens it.

## Working with AI agents

Two components connect an AI agent to your vault so it can run MolBio analyses and, when you allow writes, save results back as notes:

- **HTTP bridge**: A local server built into the plugin. It listens on `127.0.0.1:7474`, so only programs on your computer can connect to it.
- **MCP server** (`mcp-server/molbio-mcp.js`): A separate Node.js program that uses the [Model Context Protocol](https://modelcontextprotocol.io) over standard input and output. It relays tool calls from MCP clients such as Claude Code, Claude Desktop, Codex, Gemini (Antigravity CLI or Gemini CLI), and Grok Build to the bridge.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/diagrams/how-it-fits-together-dark.svg">
  <img src="docs/images/diagrams/how-it-fits-together-light.svg" alt="Your vault of Markdown notes and the MolBio views in Obsidian stay on your computer. An optional HTTP bridge on 127.0.0.1 and the MCP server connect to your AI agent, a separate program. Network lookups run only when you start one." width="880">
</picture>

Four switches under **Settings → MolBio → Advanced → HTTP bridge** (click **Show** beside **Advanced settings**) control what an agent can do. All four are off by default.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/diagrams/agent-access-switches-dark.svg">
  <img src="docs/images/diagrams/agent-access-switches-light.svg" alt="Four switches in MolBio settings, all off by default. Enable HTTP bridge lets local agents read the vault. Write access, local module runs, and outbound network fetches are three further, separate switches." width="860">
</picture>

<img src="docs/images/screenshots/agent-bridge.png" alt="The HTTP bridge group in MolBio settings: HTTP bridge port, then Enable HTTP bridge, Allow write access via HTTP bridge, Allow local module runs via HTTP bridge, and Allow outbound network fetches via HTTP bridge, all switched off, and a Connect an agent row with an Open operations list button." width="560">

| Switch | What it allows |
| --- | --- |
| Enable HTTP bridge | Authenticated local programs read plasmids and run analyses. |
| Allow write access via HTTP bridge | Authenticated programs create and change notes and reports, run a configured external aligner, open structures in local ChimeraX (when outbound network fetches are also enabled), and run Team inventory Notion actions against `api.notion.com` (with a personal team credential). |
| Allow local module runs via HTTP bridge | Programs run the modules you marked as visible to agents. |
| Allow outbound network fetches via HTTP bridge | Programs request UniProt, AlphaFold, and RCSB data through MolBio, or (when write access is also enabled) open an AlphaFold or RCSB URL in local ChimeraX. |

Every API call to the bridge needs a bearer token. MolBio creates a 256-bit token each time the bridge starts, writes it to a token file that only your operating-system user can read (macOS and Linux), and deletes the file when the bridge stops. The MCP server reads that token file automatically.

On Windows, Node.js mode and owner checks do not validate ACLs, so MolBio cannot check who can read the token file. The bridge and Team inventory are unsupported in a shared or untrusted multi-user Windows installation. [SECURITY.md](SECURITY.md) describes the security model.

The MCP server requires Node.js 26 or later. To connect an MCP client, do the following:

1. To open the bridge settings, run **MolBio: Settings: Set up agent access**, and turn on **Enable HTTP bridge**. To start with read-only access, leave **Allow write access via HTTP bridge** off.
2. Extract the `mcp-server/` folder from the release zip ([Manual install](#manual-install)) to a folder outside your vault, and run `npm ci` inside it.
3. Register the MCP server with your client. For Claude Code, add the MCP server:

   ```bash
   claude mcp add molbio -- node /absolute/path/to/mcp-server/molbio-mcp.js
   ```

   Other clients launch `node` with the absolute path to `molbio-mcp.js` as an argument in their own configuration format. [mcp-server/README.md](mcp-server/README.md) shows MCP setup for Claude Desktop, Codex, Antigravity CLI, Gemini CLI, and Grok Build, and lists all 128 tools.

4. To test the connection, send a read-only prompt:

   ```text
   Use the MolBio MCP tools. First call molbio_health, then list plasmids and
   summarize which notes have complete sequence data. Do not write to the vault.
   ```

With reads enabled, agents can read a plasmid, run a digest, design primers, or list the notebook. When you allow writes, they can also save results as notes. An edit to an existing plasmid note must carry the revision the agent read, or a preview receipt for that revision, so MolBio rejects edits based on an outdated copy. [docs/non-claude-mcp-guide.md](docs/non-claude-mcp-guide.md) covers other MCP clients.

A module is a command-line program that you configure and review in **MolBio: Settings: Module manager**. A module that you expose to agents runs on your computer with your permissions, even when bridge write access is off. Modules are process-contained on macOS and Linux (macOS denies forking, and Linux uses a private process namespace), but that is not a file/network permission sandbox. Expose only programs you have reviewed.

The Agent terminal is an advanced command. To show it, open **Settings → MolBio → Layout** and click **Show** beside **Customize layout**. Under **Ribbon and command palette**, turn on **Show all commands in the command palette**. Then run **MolBio: Help: Agent terminal and launch context** (macOS and Linux); it opens a command runner in the vault folder.

Each command you run in the Agent terminal receives a context file with the vault path, the open note, and the bridge state, giving any agent you launch there its working context. MolBio stores commands, vault paths, selections, and transcripts locally under `<configDir>/plugins/molbio/agent-runs/` inside the vault plugin folder (`<configDir>` is `.obsidian` by default, so it syncs if you sync `.obsidian/plugins/`).

## Documentation

- [docs/quick-start.md](docs/quick-start.md): hands-on walkthrough with an example EGFP sequence
- [docs/user-guide.md](docs/user-guide.md): detailed guide to workflows, editing, exporting, and troubleshooting
- [docs/feature-index.md](docs/feature-index.md): workflows and the command that opens each one
- [docs/notebook-schema.md](docs/notebook-schema.md): note properties and report formats
- [docs/custom-modules.md](docs/custom-modules.md): custom command-line module configuration
- [docs/extension-api.md](docs/extension-api.md): events and operations for other Obsidian plugins
- [docs/inventory-guide.md](docs/inventory-guide.md), [docs/team-inventory-workflow.md](docs/team-inventory-workflow.md), and [docs/notion-sync-addon.md](docs/notion-sync-addon.md): single-user and Team inventory
- [mcp-server/README.md](mcp-server/README.md): MCP server setup and full tool reference
- [docs/non-claude-mcp-guide.md](docs/non-claude-mcp-guide.md): setup for other MCP clients
- [PRIVACY.md](PRIVACY.md) and [SECURITY.md](SECURITY.md): privacy policy, Share check limits, and local security model
- [llms.txt](llms.txt): compact map of the plugin for AI agents

## Privacy and network use

MolBio has no telemetry. Opening a note sends nothing. Each request in this table follows an action you start (such as running a command or confirming a lookup) or a call from an agent that you allowed. The plugin counts how often you open some dialogs. The counts stay on your computer and are never sent.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/diagrams/what-leaves-your-machine-dark.svg">
  <img src="docs/images/diagrams/what-leaves-your-machine-light.svg" alt="MolBio sends nothing on its own. Notes, analysis, and the 3D viewer stay on your computer. Optional network features are grouped by trigger: after a prompt in the app, when you start a lookup or import, one-time downloads, and optional services that need your own account or key." width="860">
</picture>

| Service | What is sent, and when |
| --- | --- |
| NCBI BLAST (`blast.ncbi.nlm.nih.gov`) | The selected or pasted sequence and the search settings, after a consent prompt. A saved choice can skip the prompt, and **MolBio: Settings: Reset BLAST consent** brings it back. Later requests carry the returned request ID. The requests name the plugin (`tool=molbio`), as NCBI asks, and send no email address. |
| NCBI E-utilities (`eutils.ncbi.nlm.nih.gov`) | An accession to import a record, a taxon name or ID to look up taxonomy, or an accession and a coordinate range to fetch gene-neighborhood features. |
| Addgene (`addgene.org`, `*.addgene.org`) | The Addgene HTTPS GenBank download URL that you enter to import a plasmid. |
| UniProt (`rest.uniprot.org`) | A feature or gene name with an optional organism, or an accession, to find protein records and sequences. |
| AlphaFold DB (`alphafold.ebi.ac.uk`) | A UniProt accession to find a predicted structure, then the returned URL to download it. |
| RCSB PDB (`search.rcsb.org`, `data.rcsb.org`, `files.rcsb.org`) | A UniProt accession to find experimental structures, and a PDB ID to fetch metadata or coordinates. |
| ESMFold (`api.esmatlas.com`) | The full amino-acid sequence, if it is valid and at most 768 residues, to predict a structure. The structure-search prompt names this upload. |
| STRING (`string-db.org`) | A protein identifier or gene symbol, a species or taxon ID, and the network settings. |
| EMBL-EBI QuickGO (`www.ebi.ac.uk`) | Gene Ontology term IDs when you click **Fetch GO DAG**, or on dialog open when saved term IDs or active-note `molbio-go-terms` properties are present. |
| Crossref (`api.crossref.org`) | The DOI you enter in Article import or in the Module Manager DOI lookup, or a bundled sample DOI (`10.1093/molbev/mst010`, no vault data) when you run guided-setup test, **Test Adapter**, or agent-draft **Approve** on the DOI module before enabling it. Article import uses the Obsidian HTTP client; the Module Manager module runs `/usr/bin/curl`, or the curl program you choose. |
| GitHub Releases (`github.com`, `release-assets.githubusercontent.com`, `objects.githubusercontent.com`) | A fixed release-asset URL when you use a CRISPR reference or run an Operon neighborhood fetch and no readable, verified local copy (matching the expected size and SHA-256) is available. No vault data is sent. |
| Biohub (`biohub.ai`) | On an optional ESM-C or ESM3 module: **Test Adapter**, guided-setup test, and agent-draft **Approve** run before enablement and send a bundled sample protein (`MSHIQR` or masked `M_HIQR`, no vault data) with your configured Biohub API key. When enabled and run, the module sends the protein sequence you select and your Biohub API key. |
| NVIDIA (`health.api.nvidia.com`, `integrate.api.nvidia.com`) | If you point the optional Evo 2 module at the hosted NVIDIA API instead of a local NIM: **Test Adapter**, guided-setup test, and agent-draft **Approve** run before enablement and send a bundled sample DNA excerpt (`GCT` from public `EF442785.1`, no vault data) with your configured API key. When enabled and run, it sends the DNA you select and your API key. |
| Carbon endpoints (`huggingface.co`, `*.endpoints.huggingface.cloud`, `router.huggingface.co`, `api-inference.huggingface.co`, `hf.space`, or a configured OpenAI-compatible URL) | On an optional Carbon module (500M, 3B, or 8B): **Test Adapter**, guided-setup test, and agent-draft **Approve** run before the module is enabled and send a bundled sample DNA excerpt (`GCT` from public `EF442785.1`, no vault data), the test prompt, and your configured API token (`Authorization: Bearer`) to the configured endpoint. When enabled and run, it sends the DNA or RNA sequence you select (or full construct DNA including flanks for infill), the task prompt, and your configured API token. |
| Notion (`api.notion.com`) | Only with the optional Notion add-on for Team inventory: your Notion token, and the stock requests and records that [PRIVACY.md](PRIVACY.md#when-data-leaves-the-vault) lists. If your AI agent holds the Notion connection instead, MolBio sends nothing to Notion. |

Structure lookup shows a prompt before it sends anything, and so does BLAST unless you saved a choice that skips it. During **Test Adapter**, guided-setup test, agent-draft **Approve**, or normal runs, modules you add can contact the network services you configured. Review a module's endpoint, environment allowlist, and input before testing or enabling it.

Links to NCBI, UniProt, AlphaFold DB, QuickGO, the MolBio GitHub repository, the GuideScan2 repository, and conda installation guides open in your browser only when you click them.

The optional ChimeraX integration connects to a service on your own computer. The MCP server contacts the bridge on your own computer unless you explicitly allow a remote HTTPS bridge, as [SECURITY.md](SECURITY.md) describes. The 3D viewer and WebAssembly engines are bundled in `main.js`; MolBio downloads no viewer code.

For a fully offline setup, do not run network commands, and leave the HTTP bridge and its switches off. [PRIVACY.md](PRIVACY.md) has full details, including what the Share privacy check compares.

### Files MolBio reads or writes outside your vault

| Where | What |
| --- | --- |
| The operating system's temporary folder (or `MOLBIO_BRIDGE_TOKEN_FILE`) | The bridge token, in `obsidian-molbio-<user id>/bridge-<port>.token` on macOS and Linux (or `obsidian-molbio-user/bridge-<port>.token` on Windows), while the bridge runs. If `MOLBIO_BRIDGE_TOKEN_FILE` is set to an explicit absolute path, the bridge writes and removes the token there and the MCP server reads it from that path. Folders named `molbio-module-*`, `molbio-module-probe-*`, and `molbio-ext-align-*` hold a module's or an external aligner's input and output during a run. |
| The same temporary folder | A `molbio-agent-terminal-*` folder for each Agent terminal command, holding the context file, the prompt, a setup script, and a Terminal launcher. MolBio deletes folders older than 72 hours the next time it creates one. |
| `~/Library/Application Support/obsidian-molbio/module-helpers/` on macOS, `$XDG_DATA_HOME/obsidian-molbio/module-helpers/` (default `~/.local/share/…`) on Linux, `%APPDATA%\obsidian-molbio\module-helpers\` on Windows | Bundled helper scripts (`gc-skew-report`, `ro-crate-packager`, and a manifest when you click their install buttons in Module Manager on macOS or Linux; plus on Linux, the `aries-protein` Python and `crisprscore-crisprater` R wrappers when you add those recipe drafts in Module Manager or the CRISPR guide dialog). To remove them, delete the `module-helpers` folder. |
| `~/.local/state/obsidian-molbio/team-inventory/` (and optional `MOLBIO_TEAM_TOKEN_FILE`) | Per-computer state and credentials for Team inventory, one folder for each vault. When `MOLBIO_TEAM_TOKEN_FILE` is set to an explicit absolute path, the standalone MCP server reads that credential file and sends its token on `/team-inventory/` bridge requests. |
| A folder you choose | Pages that **MolBio: Team memory: Preview and write GBrain pages…** writes after you review them, with a manifest and a writer lock. The folder must be outside the vault. |
| `~/blastdb/molbio` and `~/.cache/huggingface` | Default locations that the BLAST+ and ARIES module recipes read. MolBio does not write to them. Module review also reads and hashes configured programs, scripts, and `package.json`, `.js`, or `.node` files inside fixed module folder arguments, and GuideScan2 reads the index files you supply. |
| Standard command-line tool directories (including Homebrew, system, snap, Linuxbrew, and conda locations) and `~/.conda/environments.txt` | MolBio checks these directories and reads `~/.conda/environments.txt` on macOS and Linux to detect installed tools such as Kalign, MUSCLE, and `blastn`. |
| Files and paths you select | Device files attached to a notebook entry draft (re-read when restoring the draft), plus existence checks on Team memory setup paths and any configured external aligner path. |

Inside the vault plugin folder (`<configDir>/plugins/molbio/`, where `<configDir>` is `.obsidian` by default), MolBio stores Agent terminal runs under `agent-runs/` and caches downloaded CRISPR genome indexes and *E. coli* regulatory data under `assets/`.

MolBio runs these local programs when you run the features that use them:

- The modules you configure, when you probe, test (**Test Adapter** or guided-setup test), approve an agent draft, or run an enabled module.
- Your login shell (`$SHELL -lc`, fallback `/bin/zsh`, macOS and Linux) for each command you type in the Agent terminal, and `/usr/bin/open` to start Terminal when you choose **Open in Terminal** in the Agent terminal (macOS).
- `pandoc --version` (probing `pandoc`, `/opt/homebrew/bin/pandoc`, and `/usr/local/bin/pandoc`), once per Share dialog open when **DOCX files** is selected, to check whether Pandoc is installed.
- `/usr/bin/awk` for the GC-skew and RO-Crate helpers, `/usr/bin/curl` (or the curl program you choose) for the DOI lookup, and the `python3` or `Rscript` you choose for Linux preset wrappers.
- A configured external aligner (`clustalo` or `muscle`), and the OS file manager (`shell.openPath`) when you click **Open folder** in Team memory.
- `/usr/bin/sandbox-exec` (macOS) and `unshare` (Linux) to contain a module, `/usr/bin/codesign` (macOS) to read a configured binary's signing identity during review and execution, and `taskkill` (Windows) to end a timed-out, canceled, or user-stopped process tree.

Modules receive their arguments as a list, not as a shell string. On Windows, agent-visible modules are disabled, and manual local modules run without process containment.

## Optional integrations and accounts

Core MolBio features require no account. These integrations are optional and off by default. Biohub, hosted Evo 2 on the NVIDIA API, hosted Carbon endpoints, and a direct Notion connection each need an account or key that you supply. MolBio creates no accounts, takes no payments, and shows no ads; each optional provider sets its own terms and prices.

For hosted model modules (Biohub, NVIDIA, and Carbon), supply API keys in environment variables of the Obsidian process; MolBio passes a variable only to a module whose configuration allows it. Before a module is enabled, **Test Adapter**, guided-setup test, and draft **Approve** send a bundled sample payload with your key (see [Privacy and network use](#privacy-and-network-use)).

- **Biohub**: The ESM-C and ESM3 protein language-model modules send your Biohub key (for example, `BIOHUB_API_KEY`) and the selected protein sequence to `biohub.ai`.
- **NVIDIA**: If you point the Evo 2 DNA language-model module at the hosted NVIDIA API instead of a local NIM, it sends your API key (for example, `NVIDIA_API_KEY`) and the selected DNA sequence.
- **Notion**: With the Team inventory add-on, teammates request stock changes through a Notion queue that the team hub reads, and the hub publishes a dated copy of recorded stock to a Notion database that you connect. MolBio keeps the Notion token in Obsidian secret storage. See [docs/notion-sync-addon.md](docs/notion-sync-addon.md).
- **Carbon and other sequence models**: Starter module drafts for Carbon (500M, 3B, or 8B) and other models send your configured token and selected sequence to the Hugging Face or OpenAI-compatible endpoint that you configure.
- **GBrain**: Team memory writes selected notes as Markdown pages into a folder outside the vault for use with GBrain. MolBio sends nothing to GBrain. See [docs/team-memory-gbrain-notion.md](docs/team-memory-gbrain-notion.md).

## Optional external tools

MolBio works without external tools: the built-in aligner and the digest, primer, and cloning tools need no separate installation. Some optional modules call a command-line program that you install yourself outside Obsidian. MolBio does not download or install external tools. **MolBio: Settings: Module manager** shows whether each tool is found, its path, and a copyable install command.

| Tool | Used for | Homebrew (macOS) | conda package | apt (Debian, Ubuntu) |
| --- | --- | --- | --- | --- |
| Kalign | Alignment | `brew install kalign` | `kalign3` | `sudo apt install kalign` |
| MUSCLE 5 | Alignment | not in Homebrew core | `muscle` | `sudo apt install muscle` (Debian 12 or later, or Ubuntu 24.04 or later; earlier releases carry MUSCLE 3, which MolBio does not run) |
| Clustal Omega | Alignment | not in Homebrew core | `clustalo` | `sudo apt install clustalo` |
| MAFFT (Linux only) | Alignment | not supported | `mafft` | `sudo apt install mafft` |
| BLAST+ | Search of a local BLAST database | `brew install blast` | `blast` (not built for ARM Linux) | `sudo apt install ncbi-blast+` |
| GuideScan2 | Scoring CRISPR guides against a genome index you supply | not in Homebrew core | `guidescan` | not in Debian |
| crisprScore (Linux only) | The CRISPRater scorer, through `Rscript` | not supported | `bioconductor-crisprscore`; then choose that environment's `Rscript` | not in Debian |
| Pandoc 3.12.1 or later | The DOCX route of Share | `brew install pandoc` | see the [Pandoc installation guide](https://pandoc.org/installing.html) | see the [Pandoc installation guide](https://pandoc.org/installing.html) |

For conda, run `conda create -n <name> -c conda-forge -c bioconda --strict-channel-priority <package>` with the package from the table. Conda itself must already be installed; see its installation guide for [macOS](https://docs.conda.io/projects/conda/en/latest/user-guide/install/macos.html) or [Linux](https://docs.conda.io/projects/conda/en/latest/user-guide/install/linux.html). Module Manager shows the same command with an environment named `molbio-` plus the tool (for example, `conda create -n molbio-clustalo -c conda-forge -c bioconda --strict-channel-priority clustalo` for Clustal Omega).

The environment names Module Manager uses are `molbio-kalign`, `molbio-muscle`, `molbio-clustalo`, `molbio-mafft`, `molbio-blast`, `molbio-guidescan`, and `molbio-crisprscore`. If conda asks to remove an existing environment under that name, answer `n`, and then choose **Find `<program>`** to check whether the tool is already installed. If it is not, run the command again with a different name after `-n`. Package managers contact their own servers when you run them; MolBio does not.

In Module Manager, after you install a tool, select **Find `<program>`** (or **Find `<program>` again** if a path is already set), or select **Choose file…** to pick the executable yourself. **Find** searches standard install directories, your named conda environments, and `~/.conda/environments.txt` (macOS and Linux); MolBio never runs conda. **Set up with my AI** copies a prompt that gives your AI agent the same commands.

MAFFT, the ARIES protein alignment preset, and the R-based crisprScore preset do not run under MolBio process containment on macOS because they start helper programs; use Kalign, MUSCLE, or Clustal Omega on macOS. On Windows, none of the guided-setup recipes are supported; the built-in aligner and other built-in tools remain available. A tool you install stays a disabled configuration until it passes the contained probe and the fixture test.

## Known limits

- MolBio does not validate biological results. Check generated sequences, digests, and plans before you use them in an experiment.
- Multiple sequence alignment is limited to 50 sequences. The built-in aligner slows down as you approach that limit.
- Sanger trace import and chromatogram verification read only ABIF traces (`.ab1` and `.abi`). **Build Sanger MSA** can also align sequence-only reads (from FASTA, `.seq`, GenBank, vault or inventory notes, or pasted text) without chromatogram evidence.
- SnapGene (.dna) export is experimental. Open-source tools can open the exported files. If another program rejects an export, use **MolBio: Export: Plasmid as GenBank**.
- Digests model dam and dcm methylation (under **Select enzymes → Advanced → Host methylation** in the digest dialog) but not CpG methylation.
- MolBio does not build DOCX files directly. **MolBio: Export: Share project package…** writes the inputs and the Pandoc command, and you run Pandoc.
- The Share privacy check lowers the chance of copying private text, but it cannot guarantee that none is copied. Read [what the checks do not catch](PRIVACY.md#what-the-checks-do-not-catch) before you share.

## Build from source

Building MolBio from source requires Node.js and npm. Check the `engines` field in `package.json` for supported Node.js versions (the MCP server in `mcp-server/` has its own `package.json` and requires Node.js 26 or later).

```bash
git clone https://github.com/jvogan/obsidian-molbio.git
cd obsidian-molbio
npm ci
npm test
npm run build
```

The build writes `main.js` in the repository root. Copy `main.js`, `manifest.json`, and `styles.css` to `<vault>/.obsidian/plugins/molbio/`. The restriction, open-reading-frame, and CRISPR off-target engines are WebAssembly modules committed under `src/wasm/`; the build bundles them unchanged.

## Support and contributing

Report bugs and request features in [GitHub issues](https://github.com/jvogan/obsidian-molbio/issues). Include the MolBio version, the Obsidian version, your operating system, and how you installed the plugin. Remove private sequences, tokens, and unpublished data from anything you paste. Report security problems privately through a [GitHub security advisory](https://github.com/jvogan/obsidian-molbio/security/advisories/new). Pull requests are welcome.

To support ongoing development, you can sponsor Jacob Vogan on [GitHub Sponsors](https://github.com/sponsors/jvogan).

## Citing MolBio

MolBio is free under the MIT License. Citing it is a request, not a license condition. If MolBio helps your research, please cite it using the metadata in [CITATION.cff](CITATION.cff) or the GitHub **Cite this repository** button:

> Vogan, J. (2026). *MolBio* (Version 0.1.0) [Computer software]. https://github.com/jvogan/obsidian-molbio

## Third-party notices

MolBio vendors 3Dmol.js for its hardened 3D protein viewer. 3Dmol.js is BSD-3-Clause licensed by the University of Pittsburgh and contributors, and it incorporates GLmol, Three.js, and jQuery notices. The full notice is embedded in the production bundle and kept in [`assets/3Dmol-min.js.LICENSE.txt`](assets/3Dmol-min.js.LICENSE.txt). The vendored copy disables 3Dmol string-callback evaluation and network helper functions. MolBio fetches structure files through the Obsidian `requestUrl` API before passing model text to the viewer.

3Dmol.js asks downstream users to acknowledge and cite the project. See the [3Dmol.js repository](https://github.com/3dmol/3Dmol.js) and the original paper: Rego N, Koes D. 3Dmol.js: molecular visualization with WebGL. Bioinformatics. 2015;31(8):1322-1324.

The production bundle also contains four other licensed components. The notices for the first three are embedded in `main.js`, after the 3Dmol.js notice; the DejaVu Sans notice stays inside the embedded font subset.

**yaml** 2.9.1 (ISC) reads and edits the properties and `plasmid` blocks in your notes. Its holder and permission text, from `node_modules/yaml/LICENSE`:

> Copyright Eemeli Aro <eemeli@gmail.com>
>
> Permission to use, copy, modify, and/or distribute this software for any
> purpose with or without fee is hereby granted, provided that the above
> copyright notice and this permission notice appear in all copies.
>
> THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH
> REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF MERCHANTABILITY
> AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY SPECIAL, DIRECT,
> INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES WHATSOEVER RESULTING FROM
> LOSS OF USE, DATA OR PROFITS, WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR
> OTHER TORTIOUS ACTION, ARISING OUT OF OR IN CONNECTION WITH THE USE OR
> PERFORMANCE OF THIS SOFTWARE.

**wasm-bindgen** (MIT OR Apache-2.0, Copyright (c) 2014 Alex Crichton) generates the JavaScript glue for the restriction, ORF, and off-target WebAssembly engines, and its library is compiled into each engine's `.wasm` file. The versions come from each engine's `Cargo.lock`: 0.2.118 for the restriction and ORF engines and 0.2.121 for the off-target engine. The primer engine, which also uses 0.2.118, is not part of the bundle.

MolBio uses wasm-bindgen under the MIT option. Its `LICENSE-MIT` is the same in 0.2.118 and 0.2.121, and `main.js` quotes it.

**The Rust standard library** (Apache-2.0 OR MIT) is compiled into the same three `.wasm` files: `core`, `alloc`, and the allocator glue in `std`, with **dlmalloc** 0.2.10 (MIT OR Apache-2.0), the allocator that `std` uses on WebAssembly. MolBio uses both under the MIT option. Rust 1.92.0 built the files. `main.js` carries these two copyright lines before one copy of the MIT permission text:

> Copyright (c) 2014 Alex Crichton
>
> Copyright: The Rust Project Developers (see https://thanks.rust-lang.org)

The first line covers wasm-bindgen and dlmalloc. It is the line in the wasm-bindgen `LICENSE-MIT`, and the one that the Rust toolchain's `share/doc/rust/COPYRIGHT-library.html` gives for dlmalloc. The second line covers the standard library, quoted exactly from that file.

**DejaVu Sans** 2.37 (Bitstream Vera and Arev font licenses; the DejaVu changes are public domain) supplies a Greek-letter subset that is compiled into `main.js` (`src/plasmid/digest-gel-export.ts`). The digest gel PDF export writes it into the PDF when any text on the gel uses Greek letters.

The license allows use, copying, and distribution of the font as long as its copyright and permission notice stay with every copy. The subset keeps that notice in its font name table, and the full text is in [`licenses/digest-gel-greek-font.txt`](licenses/digest-gel-greek-font.txt).

The reference data records its own sources. Each `.fmi` genome index names its NCBI accessions inside the file (`NC_000913.3` for *E. coli* K-12 MG1655, `NC_001416.1` for lambda phage, and `NC_001133.9` to `NC_001148.4` and `NC_001224.1` for *S. cerevisiae* S288C). `assets/regulondb/ecoli-k12-starter.json` records its `source` ("Hand-curated starter set sourced from published RegulonDB v14 literature and EcoCyc reference values.") and its `license_note` ("Coordinates are public knowledge from peer-reviewed papers.").

## License

[MIT](LICENSE). Copyright (c) 2026 Jacob Vogan.

MolBio is an independent project. It is not affiliated with or endorsed by Obsidian.
