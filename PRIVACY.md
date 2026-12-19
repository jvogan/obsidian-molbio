# Privacy

## What stays local

MolBio stores plasmids, features, sequences, activity metadata, and verification data in your Obsidian vault as Markdown/frontmatter. The plugin does not ship analytics or telemetry, and shows no ads.

MolBio counts how often you open some dialogs, and whether you opened each from the Graphs and lineage dialog or the command palette. The counts stay on your computer and are never sent.

When you use the Library or another view that needs the vault index, MolBio lists vault files and reads Markdown and Canvas text into memory. The index applies folder and export filters when a view requests results. Hiding a folder or export from a view still allows local indexing.

Some forms save unfinished work in device storage so you can restore it after closing Obsidian. These drafts can include names, sequences, pasted inventory rows and paths. Most form drafts expire after seven days. MolBio checks a draft when you reopen its form. Up to once a day, opening a form also checks other drafts in the same vault that have a stored expiry date. Expired data can remain on disk until a check runs. Notebook entry drafts are separate. They can include field values, links and attachment paths, and have no automatic expiry. Saving or discarding the entry clears its draft.

**Paste from clipboard** reads text only when you press the button. You can also paste directly into the text box. Opening the BLAST paste dialog does not read the clipboard or start a search. Review the text and choose **Submit to NCBI** to send it. Copy actions put text on your system clipboard, where other apps and clipboard history may retain it.

The 3Dmol structure viewer is embedded in `main.js`. The plugin does not fetch or execute viewer JavaScript from a CDN or a vault cache at runtime.

By default **Agent terminal** saves commands, vault paths, selections and output in `<configDir>/plugins/molbio/agent-runs/`. These files can sync with your plugin folder. To keep new runs in memory, open **Agent runs → Run settings and storage**, turn off **Save run history** and select **Save**. This leaves past and active runs unchanged. Source notes still record status. Temporary launch files and files written by a command have their own lifetimes.

MolBio keeps up to 50 recently opened Markdown paths in device storage for Home. An upgrade moves the existing list there. Settings bundles omit this history, the vault name, local program configurations and device permissions. They include your custom libraries, which can contain names, sequences and other private text. Review bundles before sharing, especially ones created with an older version.

On-demand CRISPR genome indexes and *E. coli* regulatory data are cached under `<configDir>/plugins/molbio/assets/`.

MolBio also writes some files outside your vault: the bridge token, temporary folders, helper programs and per-computer team inventory state. The README lists each location under "Files MolBio reads or writes outside your vault".

**Team inventory** stores device state outside the vault. The hub also keeps recovery records that can contain complete plaintext Markdown revisions of stocks and linked notes. Closing or leaving a team retains a local archive, including device identity and any hub records on that computer. Protect it like the vault. See the [Team inventory guide](docs/team-inventory-workflow.md) for details.

## Local agent access

The HTTP bridge listens on loopback only, and the MCP server connects to loopback by default:

- The bridge binds to `127.0.0.1`.
- The bridge starts off. Each vault on this device has its own access settings. After upgrading from an older release with synced permissions, enable the bridge again on each device you trust. Turning it off, resetting settings or importing a settings bundle clears bridge permissions for this vault on this device.
- The bridge switches govern requests to MolBio. Programs you allow can use their own file and network access, even with bridge writes and fetches turned off.
- Reads are available to authenticated local clients when the bridge is enabled.
- Writes, local module runs, and outbound network fetches are disabled by default and each requires its own opt-in (**Allow write access via HTTP bridge**, **Allow local module runs via HTTP bridge**, and **Allow outbound network fetches via HTTP bridge**). **Allow write access via HTTP bridge** gates note and report writes, configured external aligner runs, bridge-triggered Notion actions (with a team token), and (together with **Allow outbound network fetches via HTTP bridge**) local ChimeraX opens. **Allow outbound network fetches via HTTP bridge** gates protein and structure lookups and (together with write access) ChimeraX opens.
- The bridge requires a rotating bearer token. Its runtime-file path defaults
  to the OS temporary directory. Ensure the resolved default and any explicit
  `MOLBIO_BRIDGE_TOKEN_FILE` override are protected absolute paths outside the
  vault and repository. If you set `MOLBIO_TEAM_TOKEN_FILE` to an explicit
  absolute path, the standalone MCP server reads that credential file and sends
  its token on `/team-inventory/` bridge requests. Browser-originated requests
  are restricted to Obsidian's `app://obsidian.md` origin. Approved local CLI
  tools, scripts, and agents authenticate with the same runtime credential.
- The MCP server rejects non-loopback `MOLBIO_BRIDGE_URL` values by default.
  `MOLBIO_ALLOW_REMOTE_BRIDGE=1` is a trusted-debug-only override that allows a
  non-loopback `https://` bridge URL (requiring `MOLBIO_BRIDGE_TOKEN` or an
  explicit `MOLBIO_BRIDGE_TOKEN_FILE`).

On macOS and Linux, MolBio creates the bridge token with mode `0600`, and MCP
rejects token files with group/other permission bits. Team inventory also
checks credential and state-file ownership and group/other bits. A malicious
process already running as your OS user may still be able to read user-owned
files. On Windows, Node's mode and owner checks do not validate Windows ACLs;
MolBio relies on each file/folder DACL, typically inherited, and does not verify
it. Do not enable the bridge or use Team inventory in a shared or untrusted
multi-user Windows installation. Treat the bridge as a local integration
surface rather than a remote service.

## When data leaves the vault

Opening an ordinary note does not submit its contents. You can start a network
request in the plugin. Agents you authorize can also make supported requests
through the bridge. The table lists the built-in services and what each receives.

| Service | When and what leaves the machine | Purpose |
| --- | --- | --- |
| NCBI BLAST (`blast.ncbi.nlm.nih.gov`) | After you confirm a BLAST search: the selected or pasted sequence and the search settings; subsequent requests carry the returned request ID. A saved choice can skip the prompt; **MolBio: Settings: Reset BLAST consent** restores it. Every request also names the plugin (`tool=molbio`), as NCBI asks; no email address is sent. | Find similar sequences and retrieve results. |
| NCBI E-utilities (`eutils.ncbi.nlm.nih.gov`) | On accession import, taxonomy lookup, or operon-context lookup: the accession, taxon name/IDs, or nucleotide accession and coordinate range, respectively. | Fetch sequence records, taxonomy, or nearby feature tables. |
| Addgene (`addgene.org`, `*.addgene.org`) | On Addgene import: the Addgene HTTPS GenBank download URL that you enter. | Fetch a plasmid record. |
| UniProt (`rest.uniprot.org`) | On protein/structure lookup: a gene or feature name with optional organism filter, or a UniProt accession. When a feature carries an accession, UniProt receives it for entry metadata; when ESMFold prediction runs, UniProt receives the resolved accession for the amino-acid sequence. | Resolve the protein record and fetch its amino-acid sequence. |
| AlphaFold DB (`alphafold.ebi.ac.uk`) | On structure lookup: the selected UniProt accession and the returned coordinate-file URL. | Retrieve a predicted protein structure. |
| RCSB PDB (`search.rcsb.org`, `data.rcsb.org`, `files.rcsb.org`) | On structure lookup: the selected UniProt accession and a PDB entry ID. | Find, describe, and download experimental structures. |
| ESMFold (`api.esmatlas.com`) | On structure lookup, if the UniProt sequence is valid and at most 768 residues: the complete amino-acid sequence in a POST body. | Predict a structure. |
| STRING (`string-db.org`) | On interaction-network lookup: protein identifier or gene symbol, species/taxon ID, and network settings. | Fetch interaction partners. |
| EMBL-EBI QuickGO (`www.ebi.ac.uk`) | When you click **Fetch GO DAG**, or on dialog open when saved term IDs or active-note `molbio-go-terms` properties are present: GO term IDs. | Fetch ontology terms and ancestors. |
| Crossref (`api.crossref.org`) | On Article import and Module Manager's DOI lookup: the entered DOI (the optional local PDF path stays local). On guided-setup test, **Test Adapter**, or agent-draft **Approve** for the DOI module (before enablement): a bundled sample DOI (`10.1093/molbev/mst010`, no vault data). | Fetch citation metadata or verify the DOI module. |
| GitHub Releases (`github.com`, `release-assets.githubusercontent.com`, `objects.githubusercontent.com`) | When you use a CRISPR reference or run an Operon neighborhood fetch and no readable, verified local copy (matching the expected size and SHA-256) is available: a fixed release-asset URL. No vault sequence is sent. | Download reference data, verify its exact length and SHA-256, and cache it in the plugin folder. |
| Biohub (`biohub.ai`) | On an optional ESM-C or ESM3 module: **Test Adapter**, guided-setup test, and agent-draft **Approve** run before enablement and send a bundled sample protein (`MSHIQR` or masked `M_HIQR`, no vault data) with your configured Biohub API key. When enabled and run: the protein sequence you select and your Biohub API key. | Verify the adapter or obtain protein language-model results. |
| NVIDIA (`health.api.nvidia.com` or `integrate.api.nvidia.com`) | When you point the optional Evo 2 module at NVIDIA's hosted API instead of a local NIM: **Test Adapter**, guided-setup test, and agent-draft **Approve** run before enablement and send a bundled sample DNA excerpt (`GCT` from public `EF442785.1`, no vault data) with your configured API key. When enabled and run: the DNA you select and your API key. | Verify the adapter or obtain DNA language-model results. |
| Carbon endpoints (`huggingface.co`, `*.endpoints.huggingface.cloud`, `router.huggingface.co`, `api-inference.huggingface.co`, `hf.space`, or a configured OpenAI-compatible URL) | On an optional Carbon module (500M, 3B, or 8B): **Test Adapter**, guided-setup test, and agent-draft **Approve** run before the module is enabled and send a bundled sample DNA excerpt (`GCT` from public `EF442785.1`, no vault data), the test prompt, and your configured API token (`Authorization: Bearer`) to the configured endpoint. When enabled and run: the DNA/RNA sequence you select (or full construct DNA including flanks for infill), task prompt, and your configured API token. | Verify the adapter or run DNA/RNA sequence scoring, generation, or infill. |
| Notion (`api.notion.com`) | The optional Notion add-on sends requests during **Connect** on the Team inventory **Notion** tab or through the bridge, even if connection fails. Each direct Notion HTTP request sends the token in its header. Setup sends parent page and database IDs, titles and schemas. Preview sends data-source IDs and MolBio IDs for lookups. Submitting a request sends Name, Request ID, Item ID, Status, Intent, Amount, Reason and Expected Revision. Acknowledging a request sends Status (Done), Result and Applied Revision (empty on decline). Result is the operation ID if applied, or the reason, operator identity and timestamp if declined. Publishing sends name, MolBio ID, kind, source hash, amount, freezer, shelf, box, well and barcode for each stock not marked private. Publication also sends page IDs for updates or archives, and `in_trash: true` for archives. Previously published stocks now marked private receive these lookups and archive processing. When your AI agent holds the Notion connection instead, MolBio sends nothing to Notion; the agent does. | Carry members' stock requests to the team hub and publish a dated copy of recorded stock. |

Module Manager installs no programs. When a tool is missing it shows Homebrew, conda, or apt commands that you can copy and run yourself. Those package managers contact their own servers when you run them; MolBio does not.

BLAST and structure lookup show a disclosure before submitting data, unless you saved a BLAST choice that skips it. Other
requests follow the action you choose. Optional local modules and external-tool
adapters may send data to endpoints you configure; their inputs and destinations
depend on the adapter you configure and test or enable. In Module Manager,
**Test Adapter**, guided-setup sample tests, and clicking **Approve** on an
agent-submitted draft execute the adapter before the module is enabled and send
bundled sample input (not vault data) along with any allowlisted API token to
the configured endpoint. Enabled model modules, including the starter drafts
for Evo 2, ESM, Carbon, and other sequence models, send the DNA, RNA, or protein sequence you select to
the endpoint you configure. A module that fills a selected range sends the full
source DNA, including both flanks around the range. Review the endpoint,
environment allowlist, and input before testing, approving, or running a module. External browser links to NCBI, UniProt, AlphaFold DB, and QuickGO open only when clicked and include the selected identifier in the destination URL; links to the MolBio GitHub repository, the GuideScan2 repository, and Conda installation docs also open only when clicked. The optional ChimeraX integration uses a loopback
service on your machine rather than a third-party host and passes the selected
AlphaFold DB or RCSB PDB coordinate URL to ChimeraX.

## Sharing and exports

Two features write files that you may pass to other people. **MolBio: Export:
Share project package…** (Share) writes linked notes and sequence files to a new
folder under `MolBio/Exports/` in your vault. A vault that has a top-level
`MolBio Exports/` folder from an earlier version keeps using that folder, and
MolBio treats both folders the same way. **MolBio: Team memory: Preview and write
GBrain pages…** writes pages for GBrain, a separate team-memory tool, to a
folder that you choose outside the vault. Both write local files and upload
nothing.

Anything that syncs or backs up your vault also copies the exports folder.
The plugin never runs GBrain. The separate [GBrain add-on](addons/gbrain/README.md)
can copy reviewed pages to a local Git snapshot and index them in a dedicated
PGLite database. Its `native-*` commands use temporary services on `127.0.0.1`
for access checks and keyword search, with embeddings and model calls off.
Running GBrain separately with other settings may send page text to providers
and incur charges.

Keep the output folder, recovery copies, snapshot, database, access credentials
and verification records private. They can contain source paths, prior versions
and identifying metadata. Making a note private or removing a page locally
does not withdraw an indexed copy. [Review and verify the withdrawal](addons/gbrain/README.md#withdraw-pages)
separately. Git history, backups and other copies may still contain the data.

Fragment evidence never reaches a package, Share projection, write-up, GBrain
page or sequence-free export; the scientist's own full GenBank export keeps it
so that a PCR gene can be restored after a round trip, and that file is the
scientist's to share with care.

### Standalone exports

Map SVG and PNG files, sequence and primer files, alignment and Sanger exports,
digest gels, and their reports check the same private evidence as Share. Public
exports leave out private records or names and include a plain omission note.
For a private source, confirm **Include private data**, or **Save as private**
for an alignment report or PDF. Confirmation keeps its data intact, because
silently changing a scientific record would be misleading. Keep that export private. Saved ownership reports
retain the source's privacy for later Share exports. If privacy changes while
an export is being prepared, reopen the export and review it again.

A standalone report that would contain only an omission notice asks **Save as
private**. Accepting keeps the full report and marks it private; private
ownership is written before dependent files. Cancelling writes no report or
dependent files and shows no failure notice. An auxiliary report offered after
an export does not undo the file you already exported.

The comparison dialog's **Save as note** checks both sources and the complete
comparison for private evidence. Including private data saves the complete
comparison and its private flag in the same Markdown write. Cancelling private
consent for a saved alignment's Newick copy, a primer sequence copy, or the
primer, inventory CSV and Notebook CSV exports writes or copies nothing and
shows no failure notice.

### What Share leaves out

Share leaves out notes marked private unless you check **Include private
notes**. To mark a note, run **MolBio: Notebook: Mark note private** or set
`private: true` in its properties. A `confidential`, `privacy`, or
`sensitivity` property also marks a note private unless its value is false, no,
none, off, public, open, or unrestricted. The tags `private`, `confidential`,
`nda`, and `hold` mark a note private too.

If a note in the package links to a private note, Share stops and names the
link. Choose **Export without this link**, or open the note at that line and fix
it.

Share removes comments (`%% … %%` and `<!-- … -->`) and credentials in URLs,
such as a user name and password or a token parameter, from the notes it
copies. AB1 traces are copied as sanitized files that keep trace data and base
calls only, including the traces a Sanger alignment block reads. Other raster
images and PDFs stay out of the package. Share and write-up packages can replace
a saved digest gel with an SVG drawn from the included public report's checked
labels and fragment sizes. Pandoc packages also carry a PDF drawn from that SVG,
and the note embeds resolve to the regenerated figure. The saved PNG and its
image bytes are never copied. Private or flagged sources and gel paths, edited
saved gels, and inconsistent report data keep the usual image omission. A saved
checksum can withhold a figure; it cannot authorize copying an image. Share names
each file it leaves out under **Warnings** and in the package README, and the
note copy keeps the file name as text instead of a broken link.

### What the privacy check compares

Before it writes, Share compares the notes and file names it would copy with the
private notes in your vault. It flags:

- Six or more words in a row that also appear, in the same order, in a private
  note. Body text, headings, table cells, captions, link text and titles, image
  alt text, and most property values count. Capital letters, accents, and
  punctuation do not matter, and a hyphenated word counts as one word.
- Code-comment text, using the fence's language to recognize comments. This
  includes trailing and multiline comments, supported docstrings (Python,
  Julia, and Elixir), and code fences inside lists, quotes, or callouts. The
  same prose-matching rules apply; code syntax alone is not prose evidence.
- A private note's title, alias, or file name.
- A private sentence of fewer than six words, copied in full. It must have 20
  characters and four words, or 40 characters.
- A private heading or identifier, copied in full. An identifier is a word that
  mixes letters and digits, such as a sample or batch ID.
- Fifteen or more DNA bases in a row, including IUPAC ambiguity codes, copied
  from a private note. Case does not matter, U reads as T, and both strands
  count. Exact matches compare ambiguity codes literally; they are not expanded
  into possible sequences. With 30 original bases of sequence context, Share also
  withholds an end after up to two edits anywhere in its outer 15 bases: substitutions,
  insertions, deletions, or IUPAC codes standing in for bases. The adjacent
  inner 15 bases must stay unchanged. Compatible ambiguity codes can also
  trigger withholding. Three or more edits are outside this guarantee, including
  a codon-optimised copy of a private sequence with several synonymous
  substitutions. The check includes internal ends inside a saved alignment and
  copies across a declared circular origin, through wrapping, HTML character
  references and percent encoding. It withholds that end too, so an unchanged
  short prefix or suffix cannot escape the floor. A known private primer shorter than
  15 bases is protected by an exact full-sequence match on either strand. Whole 10–14-letter tokens also
  count without a primer label when at least 80% of their letters are A/C/G/T/U
  and the rest are IUPAC codes. Formatting and invisible separators do not hide
  these tokens. Consistently sized, base-rich groups form one sequence; nearby
  prose words stay separate. Curated reference DNA and DNA in two independent
  public source notes supply public-sequence exceptions.
- Twelve or more amino acids from a recognized protein run, copied from a
  private note. Protein-labelled fields and protein
  fences identify sequence context. Outside that context, uppercase runs must
  resemble a sequence: one residue token or consistently sized residue blocks,
  with checks on vowel content and letter patterns to avoid treating ordinary
  words as proteins. For a copied peptide, Share withholds the whole token it
  touches, including a word fused to the sequence.

A private saved alignment retains its non-public bases and new junctions as
evidence. Its verified public spans do not become private merely because the
alignment note is private. An independently private molecule or recorded private
ancestor keeps its stronger withholding rule.

Share lists each match under **Privacy review**, with the private note it came
from. Choose **Include** or **Withhold** for every match. **Write package**
stays disabled until you have. A withheld match becomes the word "withheld" in
the copy. In a plasmid sequence field, withheld bases become N and the length
stays the same. Public reference flanks beside a complete private insert can
remain intact. **Written content preview** shows the text that each file will
contain.

Generated manifest and README file-list names that match private source text
become "withheld" automatically. Share explains this under **Warnings**. A
public note's own name receives the same check: the identical text can name a
private sequence. Other matches still need their usual privacy decisions, and
the final check still blocks any private text left in the emitted files.

The GBrain projection applies the same six-word rule to each page it would
write. It skips a page that repeats text from a private note, and a page whose
name refers to one. The Team memory dialog lists that note under **Skipped for
privacy**, writes no page for it, and shows the page for every other note before
anything is written.

### What the GBrain projection writes

The **Coordination** profile, the default, writes each note's title, status,
owner, assignee, dates, tags, length, topology, sequence hash, inventory and
storage fields, and links between records. Note bodies stay in the vault. The
**Knowledge** profile also writes note bodies, with provenance blocks, embedded
note snapshots, credential-like lines, and private references removed. You must
turn on **Allow note bodies** first. Each page names the vault path of its
source note.

Knowledge withholds sequences, keeping length and hash, unless Include sequences
in knowledge profile is on. Trace and read properties stay withheld.

Neither profile writes private notes, links or paths to them, or credential-like
fields. A page carries a fixed set of properties
instead of the note's own, and a Knowledge page drops the note's comments.

### What the checks do not catch

The checks lower the chance of sharing private text. They do not guarantee it.
They are best-effort, so the preview before you send is the safeguard: read it.

Share, the agent package writer, and GBrain compare each outgoing text copy
with evidence from private notes after the copy transforms. Every written byte
counts, including hidden reference labels, link titles and HTML attributes.
HTML character references and percent-encoded URLs are checked decoded too.
Comments removed from the copy do not leave the vault. A hidden private quote
can therefore withhold an otherwise public copy.

These checks prevent accidental disclosure of the scientist's own private
material. They do not defend against deliberately crafted files that conceal
text in opaque binary data, such as prose encoded in an AB1's numeric signal
arrays. Ordinary note text, sequences, primers, names and file references remain
in scope.

The checks look for private text that was copied, not for text that was taken
apart. A private sentence split into pieces across separate fields, such as half
in a feature's name and half in its note, is not recognised as a copy. This
applies to every export with several text fields, including GenBank (.gb) and
SnapGene (.dna) exports. These files are binary, so their text fields are
checked before the file is written, and Share and project packages leave `.dna`
files out.

Private notes that live in the managed export folder (`MolBio/Exports/`, or
`MolBio Exports/` from an earlier version) are not
treated as private references when Share rewrites a note's links. A public note
that links or embeds one shows that note's name in the package (as "name (not
shared)"), although its contents are not copied.

Every export adds a line about itself to the source note's activity log, with the
output file name. The checks take private note names out of that line, but they do
not take out private text hidden in a Markdown comment (`%% ... %%`) in a file
name, in GenBank (.gb), SnapGene (.dna) and map-image exports. A report folder or a package
folder named like a private note is also recorded in the source note's metadata or
log when you agree to save a report as private, or write an agent package with
private data included. The local operation feed behind the Provenance timeline and
the Sankey view keeps private operation names and context paths, and is not marked
private; Share leaves it out.

Highly repetitive sequences, such as long runs of one base that match several
private ends, can slow the matcher noticeably.

The checks can miss a copy when:

- The private note holds the text in a code or markup form the reader does not
  recognize, such as an unsupported comment syntax, math, citations, HTML, or
  reference-style lines. Recognized comments and docstrings are compared, but
  this is not a parser for every programming language.
- Share's protein check can miss a run that looks like an ordinary word, or uses
  lowercase residues without a recognized protein label or protein fence. Label
  private protein sequences explicitly and inspect the outgoing text;
  capitalization alone is insufficient.
- Only part of a long sentence is copied. A copy of fewer than six words matches
  only when it repeats a whole private sentence, heading, name, or identifier,
  and a private sentence is checked at all only with 20 characters and four
  words, or 40 characters.
- The copy is a paraphrase. A private sentence reworded in other words does not
  match.
- A hyphen is written as a space. "Long-term" and "long term" are different
  words to the check.
- Numbers and units are involved. They match differently from prose. A run made
  only of numbers, units, and phrases such as "room temperature", "on ice",
  "in triplicate", and "according to the manufacturer's instructions" does not
  count, and a line that is mostly numbers matches only when copied in full.
- The text is in a private note's property names or in a `%%` or `<!-- -->`
  comment. The checks do not compare YAML front matter keys or those comments.
  A comment written inside a code block is compared.
- The text is a password or key typed into note text. Share removes credentials
  from URLs only. The Knowledge profile also removes lines that look like
  credentials.
- Public Share and package writers (including agent, HTTP bridge and MCP
  materialization) leave out byte-identical copies of AB1/ABIF traces up to
  32 MiB. The Sanger trace view's FASTQ copy and Sanger alignment view's
  FASTA, Clustal, report, PNG, SVG and PDF exports ask for private-export
  consent for these copies.
  This covers copies at other paths, renames and copies with disguised
  extensions that retain an ABIF signature, when a private note currently
  links or embeds the original or a readable private review records its
  binary SHA-256 revision and matching byte size. Private owners in managed
  export folders also supply this byte check. An unreadable excluded review
  in a managed folder supplies no frozen digest. These two views also check
  loaded reads and AB1 templates using the revision of their loaded bytes.
  Other standalone routes check the current source and the text.
  Edited copies, even one byte different, are not followed. For a current
  private source, the check trusts the size Obsidian reports: a wrong or stale
  positive size can hide a copy. Zero or missing sizes keep the source eligible for
  a byte read and hash for each outgoing trace candidate.
  Outgoing-file comparisons can miss a frozen review that records a trace
  digest without its size, and a review written only in the body of a note
  in a managed folder. Loaded-revision checks can still recognize a digest
  without a size. A broken link without a frozen revision supplies no digest.
  Re-save the alignment, or mark the file private, after those changes.
  Obsidian renames still update supported paths; unsaved alignments can be
  skipped.
- A private sentence split across separate fields in an export is not
  reconstructed for comparison. This limit applies to every export route.
- A public plasmid has the same name as a row of a private alignment. Share
  withholds the matching display labels in the manifest and README, but the name
  also appears in paths and in the RO-Crate metadata, and the final check then
  blocks the package with no way to continue. Rename the public note or the
  private row.

The six-word rule can also withhold text that you meant to share. A protocol
step that a public note and a private note both repeat is one case. A public
note whose own properties repeat six or more words of a private note's status is
another: Share withholds that value and the projection skips the page. In Share,
choose **Include** if the text is meant to be public. The projection has no such
choice, so reword the text.

### Before you send anything

Read **Privacy review** and **Written content preview** before you press
**Write package**, and read the page text in the GBrain preview before you press
**Write pages**. Keep sensitive text out of the notes you share. Put it in
a note marked private, and do not rely on the checks to find a copy elsewhere.

### Pandoc

MolBio does not include Pandoc and never runs it on your notes. The one time
it runs Pandoc is `pandoc --version`, when you turn on **DOCX files** in the Share
dialog, to say whether Pandoc is installed. With **DOCX files** checked, Share adds
`pandoc.yaml` and `references.json` to the package, and whoever renders the
package runs their own Pandoc. `pandoc.yaml` fixes the Markdown reader and
turns off raw TeX. The package keeps TeX math to plain paragraphs and list
items and prints every other `$` as text.

## Known limits

These limits are known. [What the checks do not
catch](#what-the-checks-do-not-catch) lists the comparison limits of Share and
GBrain.

- **Share stops when a private report repeats a public plasmid.** A private
  report, such as a saved alignment or digest, can repeat the name, ID or
  source-revision checksum of a public plasmid in the package. Share then stops
  with "Public export blocked", names the private note it matched, and writes
  no package. It offers no way to continue past the block. Rename the public
  note, rename the matching row in the private report, or remove the link, then
  refresh.
- **A failed alignment report save cannot be retried from the same result.**
  If saving writes the report's Markdown note and then reports an error, the
  next attempt stops with "Export privacy changed; reopen the export and review
  it again." Reopen the export, as the message says. The first attempt's note
  can already be in the vault without its companion files.
- **Some exports write their file without recording a private owner.**
  The three **Export: Excalidraw scene** commands, the lineage Canvas export
  (`Lineage.canvas` in the exports folder), and the Sankey PNG export write straight to the
  vault. They record no private owner before they write, and they do not leave
  private notes out. A drawing, lineage Canvas, or image built from your notes
  is not marked private, even when it names a private note, and the Sankey PNG's
  file name can be a private note's name. Check these files before you share
  them. (Strategy and cloning Canvas exports check export privacy and refuse
  private sources or matches.)
- **Edited trace copies are not followed.** The routes listed above check
  byte-identical trace copies, including renames and disguised extensions,
  under the source and review conditions listed above. Public packages omit
  matching copies and the listed standalone Sanger exports require consent.
  A one-byte edit defeats that exact-byte check. Traces over 32 MiB are
  skipped by this copy check. Wrong or stale positive source sizes, frozen
  trace digests without sizes, and body-only reviews in managed folders can
  escape the outgoing-file comparison. Zero or missing source sizes keep the
  source eligible for byte comparison. An external rename that breaks every
  private link and has no readable frozen revision also supplies no digest.
  Re-save the alignment, or mark the file private, before sharing.
- **Sentences split across fields can escape comparison.** No export route
  reconstructs a private sentence from separate fields.
- **Save as PDF… prints the write-up note as it is in the vault.** It does not
  print the package copy. Share turns the button on only when the package holds
  nothing back, and the misses listed under What the checks do not catch apply
  to the note's text.

## Release artifacts

Standard Obsidian installs receive `main.js`, `manifest.json`, and `styles.css`.
`main.js` embeds the worker code, the WebAssembly engines, and the 3Dmol viewer;
the viewer module starts only when a structure opens. The build removes
3Dmol's string-callback evaluation and network helpers and includes its BSD
notice. The viewer needs no download, `<script>` injection, or `eval`. The
manual install archive also contains the reference-data files and the
third-party notices.
