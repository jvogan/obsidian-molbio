# MolBio local tool adapters

A local tool adapter tells MolBio how to run a command and read its output. Use adapters for multiple-sequence alignment, local searches, reports, and exports. A connected MCP client can submit a disabled draft for you to review in Module Manager.

## Guided setup

Open **MolBio: Settings: Module manager**. It has three tabs: **Available** (the tools to set up, then **Starter recipes**), **Installed** (the modules you have added, with the filters **All**, **Alignment**, **Analysis**, **To review** and **For AI agents**) and **Health**. The **Available** tab opens first when no module is configured. Once a module exists, Module Manager opens on **Installed**, and **Available** remains a tab. In **Available**, choose a capability and a tool.

| Capability | Tool |
| --- | --- |
| Align sequences | Kalign, Clustal Omega, MUSCLE, MAFFT, or ARIES protein alignment (Linux) |
| Score CRISPR guides | crisprScore CRISPRater or GuideScan2 |
| Look up papers by DOI | `curl` with Crossref |
| GC-skew report | MolBio’s bundled GC-skew helper |
| Package for sharing | MolBio’s bundled RO-Crate helper |
| Search a local BLAST database | BLAST+ |

### Install and find external tools

1. Open the tool card. It shows whether MolBio found an executable and displays the path when found.
2. If the card reads that the program was not found on this computer, use **Copy** beside the Homebrew, conda, or apt command shown for your system. Run the command in your terminal. The table after these steps lists the commands. Use **Set up with my AI** to copy a setup prompt for your assistant.
3. Click the program’s **Find** button (for example, **Find Clustal Omega**) to refresh the list, or **Choose file…** to select the executable. If MolBio lists multiple copies, select the one you want.
4. Run the card’s sample test. After it passes, turn on the module.
5. Use the tool in its associated workflow. To keep an analysis result, use the save action on the result.

MolBio installs no programs. Module Manager shows these commands for each tool:

| Tool | macOS | Linux |
| --- | --- | --- |
| Kalign | `brew install kalign`, or `conda create -n molbio-kalign -c conda-forge -c bioconda --strict-channel-priority kalign3` | `sudo apt install kalign`, or the same conda command |
| Clustal Omega | `conda create -n molbio-clustalo -c conda-forge -c bioconda --strict-channel-priority clustalo` | `sudo apt install clustalo`, or the same conda command |
| MUSCLE | `conda create -n molbio-muscle -c conda-forge -c bioconda --strict-channel-priority muscle` | `sudo apt install muscle` (Debian 12 or Ubuntu 24.04 and later; earlier releases carry MUSCLE 3, which MolBio does not run), or the same conda command |
| MAFFT | not supported | `sudo apt install mafft`, or `conda create -n molbio-mafft -c conda-forge -c bioconda --strict-channel-priority mafft` |
| GuideScan2 | `conda create -n molbio-guidescan -c conda-forge -c bioconda --strict-channel-priority guidescan` | the same command |
| crisprScore (CRISPRater) | not supported; use the built-in CRISPRater scorer | `conda create -n molbio-crisprscore -c conda-forge -c bioconda --strict-channel-priority bioconductor-crisprscore`, then choose that environment’s `Rscript` |
| BLAST+ | `brew install blast`, or `conda create -n molbio-blast -c conda-forge -c bioconda --strict-channel-priority blast` | `sudo apt install ncbi-blast+`, or the conda command (not built for ARM Linux) |

The conda commands need conda to be installed already; see its install guide for [macOS](https://docs.conda.io/projects/conda/en/latest/user-guide/install/macos.html) or [Linux](https://docs.conda.io/projects/conda/en/latest/user-guide/install/linux.html). Each one makes an environment whose name starts with `molbio-`. If conda asks to remove an environment that already exists under that name, answer `n`, then click **Find**: the tool may already be there. If it is not, run the command again with a different name after `-n`.

MAFFT and the R-based crisprScore preset run on Linux only, because macOS blocks their helper processes. On macOS, use Kalign, Clustal Omega, or MUSCLE. ARIES has no package; prepare it as described in the next section. A program you install stays a disabled configuration until it passes the sandboxed probe and the sample test, and agent use is a separate choice.

The MUSCLE recipe uses MUSCLE 5 options and writes the alignment to a file. The built-in aligner requires no installation.

### Kalign, ARIES, and crisprScore presets

Kalign writes aligned FASTA to the run’s output file. The preset uses `-i`, `-o`, `--format fasta`, and `--type {{msaType}}` so DNA inputs use DNA scoring. MolBio substitutes `protein` in protein mode, `rna` for nucleotide inputs containing U but no T, and `dna` for other nucleotide inputs.

**Updating an existing Kalign setup** is optional. MolBio keeps your approved arguments unchanged. To adopt automatic scoring, open **Module Manager → Installed → Kalign → Edit**. Under **Advanced**, add `--type` and `{{msaType}}` as separate arguments, replacing any existing `--type` pair. Clear **Enable after save** and save the module. Run **Probe**, then **Test Adapter**. After both pass, select **Approve**.

Kalign 3.4 and earlier use [GPL-3.0](https://github.com/TimoLassmann/kalign/blob/v3.4.0/COPYING). Versions 3.5 and later use [Apache-2.0](https://github.com/TimoLassmann/kalign/blob/main/COPYING). Check the license of the version you install.

On Linux, the ARIES recipe uses an environment with Python 3.10 or later, ARIES, Clustal Omega, and cached model weights. Choose that environment’s `python3` and set `--cache-dir` to the existing cache. The ARIES wrapper runs offline and limits inputs to 1,022 residues per sequence by default.

The external crisprScore preset runs CRISPRater through `Rscript` on Linux. Choose the executable from an environment that contains crisprScore. In **Find CRISPR guides**, the built-in **CRISPRater (crisprScore-compatible)** option under **Ranking** runs locally without R.

GuideScan2 checks guide specificity against a local index. After the tool passes its test, choose **Add a local genome index**. Select the index’s `.forward` file and keep its `.reverse` and `.gs` files in the same folder. The reference test uses RefSeq contig names. MolBio records the hashes of the index files and the selected assembly in the saved review.

GuideScan2 comes from the Bioconda `guidescan` package. MolBio does not redistribute the executable or a genome index. Bioconda lists the license of the 2.2.1 package as Unknown, and that release bundles SDSL under GPL-3.0-or-later. The current [upstream source](https://github.com/pritykinlab/guidescan-cli) carries MIT terms that were added after the 2.2.1 release. Module Manager shows these license notes with a link to the source.

### BLAST+ on a local database

BLAST+ searches a local nucleotide database with `blastn`. The preset runs on macOS and Linux.

1. Install BLAST+ using the instructions on its tool card.
2. Build a nucleotide database outside your vault. For example, with your FASTA file in the current folder, run:

   ```sh
   mkdir -p ~/blastdb
   makeblastdb -in my-sequences.fasta -dbtype nucl -parse_seqids -out ~/blastdb/molbio
   ```

3. In Module Manager, open **Available → Search a local BLAST database** and select `blastn`.
4. If you use a database other than `~/blastdb/molbio`, open **Edit command and arguments**. Set the argument after `-db` to the full database prefix you passed to `-out`, without a filename extension.
5. Click **Test with a sample sequence**. After it passes, click **Turn on BLAST+**.
6. Choose **Run on the open plasmid**. To search selected bases, select a range in the Molecular Workbench and choose **Run module** in the selection actions.

The hit table shows subject IDs, identity, alignment length, E-value, and query and subject coordinates. Save the result to keep the complete tabular output. If the test cannot open the database, check the `-db` prefix and confirm you built it with `-dbtype nucl`. When the database folder contains spaces, run `makeblastdb` from inside that folder and use a name without spaces for `-out`.

### What guided setup detects

MolBio checks common executable folders and named conda environments, such as `~/miniforge3/envs/*/bin`. It checks files without running a package manager. When you choose a different executable or change the arguments, run the sample test and approve the changed configuration again.

### Bundled helpers

The GC-skew report and RO-Crate packager use small `awk` programs bundled with MolBio. Click the helper’s **Install** button (for example, **Install the GC-skew report helper**) in Module Manager to write the bundled file to disk outside your vault. Select **Reinstall helper** to restore the bundled copy when Module Manager reports a changed file.

### Tool status on module cards

Check the executable path, test result, and approval status on the module card. Use **Advanced: command, arguments, and environment** to inspect the command and the environment variable names it requests.

## Multiple-sequence alignment (MSA) capacity

The built-in aligner accepts up to 50 sequences, 20,000 symbols per sequence, and 100,000 symbols total. It also limits pairwise alignment work. External backends accept up to 50 sequences, 100,000 symbols per sequence, and 1,000,000 symbols total. Imported alignments and external alignment output count gaps toward the 100,000-column and 1,000,000-character limits.

The MSA dialog shows the selected backend’s limits. An external tool can impose its own limits.

## Add an MSA backend

Use guided setup for the listed tools. To edit a template, open **More → Add alignment templates (MSA)** in Module Manager.

1. Open the draft for your tool.
2. Set `commandPath` to the absolute path of your executable and review the arguments.
3. Click **Probe**, then **Test Adapter** (which runs the command on bundled sample input before the module is enabled; for hosted-model or remote recipes with a live endpoint and allowlisted token, this contacts that endpoint without sending vault data).
4. Approve the adapter after both checks pass.
5. Open **MolBio: MSA: Align sequences…** and choose the enabled backend.

## Add a CLI tool

Use **New** in Module Manager to enter a configuration. Use **More → Copy the adapter prompt** (under **Prompt for an AI agent**) to copy a prompt for an MCP client that can submit a draft.

Choose a command that reads from a file, standard input, or one argument. It can write to standard output or an output file. Use `{{input}}` where the input file path or argument belongs. Use `{{output}}` for an output file path. Keep note writes in MolBio’s save actions.

Module previews show an excerpt of large results. Saved module reports can hold up to 1 MiB of output. Use an artifact export for larger output.

### Adapter contracts

For MSA, set `kind: "msa"` and `toolClass: "msa"`. Return each FASTA record with a unique identifier, equal aligned row lengths, and the same ungapped sequence. Declare the alphabets your tool handles. Send diagnostics to standard error so standard output matches the declared format.

Use `requiredOutputHeaders` to declare TSV or CSV columns. Choose a sample input that lets you check the output format and contents. A version probe checks whether the command starts. The adapter test checks a sample run.

## Submit and review an MCP module draft

1. Turn on **Enable HTTP bridge** and **Allow write access via HTTP bridge** under **Settings → MolBio → Advanced → HTTP bridge**.
2. Have your MCP client call `molbio_submit_module_draft` with `enabled: false` and `agentEnabled: false`. MolBio stores the draft without running the command.
3. Click **Review** in the MolBio notice and inspect the executable, arguments, input and output formats, and environment variable names.
4. Click **Approve** to run the probe and sample test on bundled sample input (for remote or hosted-model adapters with a live endpoint and allowlisted token, this contacts that endpoint without sending vault data). After both pass, the draft is available to your MCP client. A changed configuration requires approval again.
5. To run approved adapters through MCP, turn on **Allow local module runs via HTTP bridge**. The client can call `molbio_list_modules`, then `molbio_probe_module` and `molbio_run_module`.

Use `molbio_get_module_draft` with the returned `draftId` to check the review status. Each run takes one input form. Use `input`, `sequences`, `json`, or a source-bound `source` range. The response can contain excerpts. If MolBio saves a report, `report.path` gives the path to the complete saved output. See the [MCP result contract](../mcp-server/README.md#local-tool-adapters).

## Safety model

- Approve executable paths, arguments, and configured scripts you trust. MolBio records hashes for the configuration and checked files. If these change, review the adapter again.
- MolBio starts commands directly with an array of arguments. The command runs with your operating system permissions for file and network access. The bridge write switch governs MolBio’s note writes.
- The runner passes a fixed `PATH`, a temporary home directory, and only the environment variable names selected in `environmentAllowlist`. Keep credentials in the environment.
- Argument input has a 16 KiB limit. Use file or standard input for larger inputs or data you want to keep out of process listings.
- The runner caps captured standard output and error at a combined 25 MiB and checks output files separately. A timeout stops the adapter process tree on supported systems.
- macOS blocks adapters from starting child processes. Linux runs adapters in an unprivileged user and PID namespace. On Windows, use reviewed adapters in the local interface with MCP exposure off.

## Adapter configuration

```json
{
  "schemaVersion": 2,
  "id": "mafft",
  "label": "MAFFT",
  "description": "Run MAFFT for local multiple sequence alignment.",
  "kind": "msa",
  "toolClass": "msa",
  "enabled": false,
  "commandPath": "/usr/bin/mafft",
  "args": ["--quiet", "--auto", "{{input}}"],
  "inputFormat": "fasta",
  "outputFormat": "aligned-fasta",
  "inputBinding": { "mode": "file", "filename": "input.fasta" },
  "outputBinding": { "mode": "stdout", "filename": "output.fasta" },
  "probeArgs": ["--version"],
  "environmentAllowlist": [],
  "capabilities": ["msa", "dna", "protein"],
  "reportKind": "msa",
  "timeoutMs": 60000,
  "agentEnabled": false
}
```

Supported kinds: `msa`, `analysis`, `report`, `export`, `importer`,
`literature`, `inventory`, `eln-export`.

Supported tool classes: `msa`, `motif-scan`, `sequence-analysis`, `qc`,
`report`, `export`, `artifact-import`, `literature`, `citation`, `inventory`,
`eln-export`, `ro-crate`, `generic`.

Supported input bindings: `file`, `stdin`, `argument`.

Supported output bindings: `stdout`, `file`.

Supported formats: `fasta`, `aligned-fasta`, `clustal`, `stockholm`, `json`,
`tsv`, `csv`, `text`.

## Recipe examples

Use the absolute path of your installed tool for `commandPath`. The motif scanner and report parser examples use placeholder executables.

### MAFFT

The MAFFT configuration example uses `--quiet` on Linux. Use a different aligner on macOS because MAFFT starts helper processes.

### Custom motif scanner

```json
{
  "schemaVersion": 2,
  "id": "custom-motif-scanner",
  "label": "Custom Motif Scanner",
  "description": "Scan FASTA input for a user-defined motif and emit a structured hit report.",
  "kind": "analysis",
  "toolClass": "motif-scan",
  "enabled": false,
  "commandPath": "/usr/local/bin/motif-scanner",
  "args": ["--motif", "ATGCGT", "{{input}}"],
  "inputFormat": "fasta",
  "outputFormat": "json",
  "inputBinding": { "mode": "file", "filename": "input.fasta" },
  "outputBinding": { "mode": "stdout", "filename": "motifs.json" },
  "probeArgs": ["--version"],
  "capabilities": ["motif", "sequence-analysis"],
  "reportKind": "motif-scan",
  "timeoutMs": 30000,
  "agentEnabled": false
}
```

### GC-skew report

Under **Available**, choose the GC-skew report and install the bundled helper. Guided setup configures `awk` to read FASTA and report GC content and GC skew.

### Report-only parser

```json
{
  "schemaVersion": 2,
  "id": "report-only-parser",
  "label": "Report-Only Parser",
  "description": "Format a JSON payload as a text report.",
  "kind": "report",
  "toolClass": "report",
  "enabled": false,
  "commandPath": "/usr/local/bin/report-only-parser",
  "args": ["{{input}}"],
  "inputFormat": "json",
  "outputFormat": "text",
  "inputBinding": { "mode": "file", "filename": "input.json" },
  "outputBinding": { "mode": "stdout", "filename": "report.txt" },
  "probeArgs": ["--version"],
  "capabilities": ["report", "parser"],
  "reportKind": "generic-report",
  "timeoutMs": 30000,
  "agentEnabled": false
}
```

## ESM, Carbon, and Evo 2 sequence models

Optional adapters are off by default and return results for review from Evo 2 through NVIDIA’s API or your local NIM, ESM-C and ESM3 through Biohub, or a Carbon endpoint you configure, using your own account or key where required. Running **Test Adapter**, guided-setup test, or agent-draft **Approve** executes the adapter before enablement and sends bundled sample input (no vault data) plus any allowlisted API token to the configured endpoint.

## Copy-paste MCP prompts

### Draft a generic report adapter

```text
Submit a disabled MolBio module draft for my trusted report command.
Use the absolute executable path I provide, schemaVersion 2, kind "report",
toolClass "report", JSON file input, and JSON on stdout. Keep enabled and
agentEnabled false. Use molbio_submit_module_draft and wait for my review.
```

### Use a reviewed module

```text
Call molbio_health and molbio_list_modules. Probe the approved module before
running it. Set saveReport to false unless I ask you to save a report.
```
